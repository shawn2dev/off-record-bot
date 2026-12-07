import assert from 'node:assert/strict';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, lstatSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { REST, Routes } from 'discord.js';
import {
  migrationHash,
  planExperienceReset,
  resetExperience,
  verifyExperienceReset,
  assertMigrationDiscordMember,
} from '../src/xp-experience-migration.js';
import {
  transferExperience,
  verifyExperienceTransfer,
  prepareExperienceResume,
} from '../src/xp-experience-transfer.js';

process.umask(0o077);
const [mode, databasePath, directory, ...extra] = process.argv.slice(2);
assert.ok(
  [
    'plan',
    'reset',
    'verify',
    'transfer',
    'verify-transfer',
    'prepare-resume',
  ].includes(mode) &&
    databasePath &&
    directory &&
    extra.length === 0,
  'Usage: node reset-experience.mjs plan|reset|verify|transfer|verify-transfer|prepare-resume DATABASE PROTECTED_DIRECTORY',
);
assert.equal(process.getuid(), 0, 'Run the offline tool as root.');
const directoryStat = lstatSync(directory);
assert.ok(directoryStat.isDirectory());
assert.equal(directoryStat.uid, 0);
assert.equal(directoryStat.mode & 0o777, 0o700);
const service = Object.fromEntries(
  execFileSync(
    'systemctl',
    [
      'show',
      'off-record-xp',
      '-p',
      'ActiveState',
      '-p',
      'SubState',
      '-p',
      'MainPID',
    ],
    { encoding: 'utf8' },
  )
    .trim()
    .split('\n')
    .map((line) => line.split('=')),
);
assert.equal(service.ActiveState, 'inactive', 'The runtime must be stopped.');
assert.equal(service.SubState, 'dead');
assert.equal(service.MainPID, '0');
const read = (name) => {
  const path = join(directory, name);
  const info = lstatSync(path);
  assert.ok(info.isFile() && !info.isSymbolicLink());
  assert.equal(info.uid, 0);
  assert.equal(info.mode & 0o777, 0o600);
  return readFileSync(path);
};
const json = (name) => JSON.parse(read(name));
const manifest = json('manifest.json');
const verification = json('stage3-verification.json');
const snapshotBytes = read('members.json');
const previewBytes = read('preview-integer-floor.json');
const settingsBytes = read('settings.json');
const inputs = {
  snapshot: JSON.parse(snapshotBytes),
  preview: JSON.parse(previewBytes),
  settings: JSON.parse(settingsBytes),
  snapshotHash: migrationHash(snapshotBytes),
  previewHash: migrationHash(previewBytes),
};
const approvedRoles = new Map();
if (existsSync(join(directory, 'approved-role-drift.json'))) {
  const approvalBytes = read('approved-role-drift.json');
  const approval = JSON.parse(approvalBytes);
  const review = json('stage4-drift-review.json');
  assert.equal(approval.approval, 'role-only-continue-stage4');
  assert.equal(approval.snapshotHash, inputs.snapshotHash);
  assert.equal(approval.previewHash, inputs.previewHash);
  assert.equal(
    approval.reviewHash,
    migrationHash(read('stage4-drift-review.json')),
  );
  assert.ok(
    JSON.stringify(approval.members) ===
      JSON.stringify(review.differences.rolesChanged),
  );
  assert.ok(
    Object.entries(review.changeCounts).every(
      ([key, value]) => key === 'rolesChanged' || value === 0,
    ),
  );
  for (const change of approval.members) {
    const source = inputs.snapshot.members.find(
      (member) => member.userId === change.userId,
    );
    assert.ok(source && !approvedRoles.has(change.userId));
    assert.ok(
      JSON.stringify([...source.roleIds].sort()) ===
        JSON.stringify([...change.before].sort()),
    );
    assert.ok(
      Array.isArray(change.after) &&
        change.after.every(
          (id) => typeof id === 'string' && /^\d{17,20}$/.test(id),
        ),
    );
    approvedRoles.set(change.userId, change.after);
  }
  inputs.approvedRoleDriftHash = migrationHash(approvalBytes);
}
assert.equal(inputs.snapshotHash, manifest.snapshotHash);
assert.equal(inputs.previewHash, verification.previewHash);
assert.equal(inputs.preview.summary.targets, verification.targetsChecked);
assert.equal(inputs.preview.summary.totalXp, verification.totalXp);
const settingsFile = manifest.files.find(
  (file) => file.name === 'settings.json',
);
assert.ok(settingsFile, 'The frozen settings digest is missing.');
assert.equal(migrationHash(settingsBytes), settingsFile.sha256);
const dbStat = lstatSync(databasePath);
assert.equal(`${dbStat.dev}:${dbStat.ino}`, manifest.sourceIdentity);
const runtimeDirectory = fileURLToPath(new URL('../', import.meta.url));
assert.equal(
  readFileSync(join(runtimeDirectory, 'RELEASE'), 'utf8').trim(),
  manifest.release,
);
const runtimeFiles = json('stage4-runtime-files.json');
for (const required of [
  'src/xp-bot.js',
  'src/xp-data-epoch.js',
  'src/xp-economy.js',
  'src/xp-api.js',
  'src/xp-error-locale-ko.js',
  'src/xp-api-maintenance.js',
  'src/xp-experience-migration.js',
  'src/xp-experience-transfer.js',
  'scripts/reset-experience.mjs',
])
  assert.ok(
    runtimeFiles.files.some((file) => file.name === required),
    'An installed runtime guard is missing.',
  );
for (const file of runtimeFiles.files) {
  assert.match(file.name, /^(src|scripts)\/[a-z0-9-]+\.(js|mjs)$/);
  assert.equal(
    migrationHash(readFileSync(resolve(runtimeDirectory, file.name))),
    file.sha256,
    'Installed runtime code differs from the verified guard build.',
  );
}
const runtimeFilesHash = migrationHash(JSON.stringify(runtimeFiles));
const backupBytes = read('pre-stage4.sqlite');
const backupHash = migrationHash(backupBytes);
const database = new DatabaseSync(databasePath, {
  readOnly: !['reset', 'transfer', 'prepare-resume'].includes(mode),
});
try {
  if (mode === 'plan') {
    const plan = planExperienceReset(database, inputs);
    const backup = new DatabaseSync(join(directory, 'pre-stage4.sqlite'), {
      readOnly: true,
    });
    try {
      assert.equal(
        backup.prepare('PRAGMA integrity_check').get().integrity_check,
        'ok',
      );
      assert.ok(
        JSON.stringify(planExperienceReset(backup, inputs)) ===
          JSON.stringify(plan),
        'The fresh backup does not match the stopped runtime database.',
      );
    } finally {
      backup.close();
    }
    const record = { plan, backupHash, runtimeFilesHash };
    writeFileSync(
      join(directory, 'stage4-reset-plan.json'),
      `${JSON.stringify(record, null, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    console.log(
      JSON.stringify({
        status: 'reset-plan-ready',
        membersToReset: plan.membersToReset,
        migrationTargets: plan.migrationTargets,
        productionWritesPerformed: false,
      }),
    );
  } else {
    const record = json('stage4-reset-plan.json');
    assert.equal(record.backupHash, backupHash);
    assert.equal(record.runtimeFilesHash, runtimeFilesHash);
    if (['reset', 'transfer', 'prepare-resume'].includes(mode)) {
      assert.match(process.env.XP_OWNER_ID ?? '', /^\d{17,20}$/);
      assert.ok(process.env.XP_DISCORD_TOKEN && process.env.XP_APPLICATION_ID);
      const rest = new REST({
        version: '10',
        timeout: 20000,
        retries: 2,
      }).setToken(process.env.XP_DISCORD_TOKEN);
      const bot = await rest.get(Routes.user('@me'));
      assert.ok(
        bot.bot && bot.id === process.env.XP_APPLICATION_ID,
        'The bot identity does not match.',
      );
      const members = new Map();
      let after;
      for (;;) {
        const page = await rest.get(
          Routes.guildMembers(inputs.snapshot.guildId),
          {
            query: new URLSearchParams({
              limit: '1000',
              ...(after ? { after } : {}),
            }),
          },
        );
        assert.ok(Array.isArray(page));
        let highest = after ? BigInt(after) : 0n;
        for (const member of page) {
          assert.match(member.user?.id, /^\d{17,20}$/);
          assert.ok(!members.has(member.user.id));
          members.set(member.user.id, member);
          if (BigInt(member.user.id) > highest)
            highest = BigInt(member.user.id);
        }
        if (page.length < 1000) break;
        assert.ok(!after || highest > BigInt(after));
        after = highest.toString();
      }
      const humans = [...members.values()].filter((member) => !member.user.bot);
      assert.equal(
        humans.length,
        inputs.snapshot.members.length,
        'Discord membership changed; obtain a new approval.',
      );
      for (const source of inputs.snapshot.members) {
        assertMigrationDiscordMember(
          source,
          members.get(source.userId),
          approvedRoles.get(source.userId),
        );
      }
      database.exec(
        'PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000',
      );
      const preparation = {};
      if (mode === 'prepare-resume') {
        const proof = json('stage6-verification.json');
        assert.equal(proof.stage6Complete, true);
        assert.equal(proof.snapshotHash, inputs.snapshotHash);
        assert.equal(proof.previewHash, inputs.previewHash);
        assert.equal(proof.levelAndBalanceErrors, 0);
        assert.equal(proof.targetsChecked, inputs.preview.summary.targets);
        assert.equal(proof.ledgerEntries, inputs.preview.summary.targets);
        assert.equal(proof.totalXp, inputs.preview.summary.totalXp);
        const dashboard = json('stage7-dashboard-verification.json');
        assert.equal(
          dashboard.url,
          'https://dashboard.off-record-bot.workers.dev/',
        );
        assert.equal(dashboard.epochAware, true);
        assert.equal(dashboard.assetsChecked, 9);
        const backup = new DatabaseSync(join(directory, 'pre-stage7.sqlite'), {
          readOnly: true,
        });
        try {
          read('pre-stage7.sqlite');
          verifyExperienceTransfer(backup, inputs, record.plan);
        } finally {
          backup.close();
        }
        preparation.members = members;
        preparation.approvedRoles = approvedRoles;
        preparation.verificationHash = migrationHash(
          read('stage6-verification.json'),
        );
        preparation.dashboardVersion = dashboard.assetVersion;
      }
      const apply =
        mode === 'reset'
          ? resetExperience
          : mode === 'prepare-resume'
            ? prepareExperienceResume
            : transferExperience;
      const result = apply(database, inputs, record.plan, {
        actorId: process.env.XP_OWNER_ID,
        runtimeStopped: true,
        ...preparation,
      });
      writeFileSync(
        join(
          directory,
          mode === 'reset'
            ? 'stage4-reset-result.json'
            : mode === 'prepare-resume'
              ? 'stage7-prepare-result.json'
              : 'stage5-transfer-result.json',
        ),
        `${JSON.stringify(result, null, 2)}\n`,
        { mode: 0o600 },
      );
      console.log(
        JSON.stringify({
          status:
            mode === 'reset'
              ? 'personal-records-reset'
              : mode === 'prepare-resume'
                ? 'resumption-prepared-bot-still-paused'
                : 'balances-transferred',
          ...result,
        }),
      );
    } else {
      const verify =
        mode === 'verify' ? verifyExperienceReset : verifyExperienceTransfer;
      const result = verify(database, inputs, record.plan);
      console.log(
        JSON.stringify({
          status: mode === 'verify' ? 'reset-verified' : 'transfer-verified',
          ...result,
        }),
      );
    }
  }
} finally {
  database.close();
}
