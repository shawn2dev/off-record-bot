import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  assertExperienceMigrationInputs,
  assertMigrationDiscordMember,
  experienceMembershipHash,
  migrationHash,
  verifyExperienceReset,
} from './xp-experience-migration.js';
import { xpDataEpoch } from './xp-data-epoch.js';
import { xpForLevel } from './xp.js';

function preservedStateHash(db, guildId, epoch) {
  const hash = createHash('sha256');
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'xp_%' ORDER BY name",
    )
    .all();
  for (const { name } of tables) {
    assert.match(name, /^xp_[a-z_]+$/);
    hash.update(`${name}\n`);
    const filter =
      name === 'xp_ledger'
        ? ' WHERE guild_id != ?'
        : name === 'xp_audit'
          ? " WHERE NOT (guild_id=? AND action='migration.balances' AND json_extract(details_json,'$.epoch')=?)"
          : '';
    const args =
      name === 'xp_ledger'
        ? [guildId]
        : name === 'xp_audit'
          ? [guildId, epoch]
          : [];
    for (const row of db
      .prepare(`SELECT * FROM ${name}${filter} ORDER BY rowid`)
      .iterate(...args)) {
      if (name === 'xp_members' && row.guild_id === guildId) row.xp_milli = 0;
      hash.update(`${JSON.stringify(row)}\n`);
    }
  }
  return hash.digest('hex');
}

function transferMarker(db, guildId, epoch) {
  const rows = db
    .prepare(
      "SELECT details_json FROM xp_audit WHERE guild_id=? AND action='migration.balances' AND json_extract(details_json,'$.epoch')=?",
    )
    .all(guildId, epoch);
  assert.ok(rows.length <= 1, 'Duplicate migration execution records.');
  return rows.length ? JSON.parse(rows[0].details_json) : null;
}

function ledgerDetails(inputs, entry, runId) {
  const baseXp =
    entry.sourceLevel === null
      ? 0
      : xpForLevel(entry.sourceLevel, inputs.snapshot.formula);
  return JSON.stringify({
    runId,
    snapshotHash: inputs.snapshotHash,
    sourceLevel: entry.sourceLevel,
    baseXp,
    bonusXp: entry.transferXp - baseXp,
    rounding: inputs.preview.rounding,
  });
}

export function verifyExperienceTransfer(db, inputs, plan) {
  const guildId = assertExperienceMigrationInputs(db, inputs);
  const migration = xpDataEpoch(db, guildId);
  assert.ok(
    migration?.pending && migration.epoch === plan.epoch,
    'The migration is not awaiting final approval.',
  );
  assert.equal(plan.snapshotHash, inputs.snapshotHash);
  assert.equal(plan.previewHash, inputs.previewHash);
  assert.equal(
    plan.approvedRoleDriftHash,
    inputs.approvedRoleDriftHash ?? null,
  );
  assert.equal(experienceMembershipHash(db, guildId, 1), plan.membershipHash);
  const result = transferMarker(db, guildId, plan.epoch);
  assert.ok(result, 'The balance transfer execution record is missing.');
  assert.equal(result.planHash, migrationHash(JSON.stringify(plan)));
  assert.equal(result.snapshotHash, plan.snapshotHash);
  assert.equal(result.previewHash, plan.previewHash);
  assert.equal(result.approvedRoleDriftHash, plan.approvedRoleDriftHash);
  assert.equal(result.cutoverAt, migration.cutoverAt);
  const entries = new Map(
    inputs.preview.entries.map((entry) => [entry.userId, entry]),
  );
  for (const member of db
    .prepare('SELECT * FROM xp_members WHERE guild_id=?')
    .iterate(guildId)) {
    assert.ok(
      member.xp_milli === (entries.get(member.user_id)?.transferMilli ?? 0),
      'A balance differs from the approved preview.',
    );
  }
  const ledger = db
    .prepare('SELECT * FROM xp_ledger WHERE guild_id=? ORDER BY user_id')
    .all(guildId);
  assert.equal(ledger.length, entries.size);
  for (const row of ledger) {
    const entry = entries.get(row.user_id);
    assert.ok(entry, 'Unexpected migration ledger member.');
    assert.ok(
      row.operation_key === result.runId &&
        row.kind === 'migration' &&
        row.delta_milli === entry.transferMilli &&
        row.balance_after === entry.transferMilli &&
        row.request_json === ledgerDetails(inputs, entry, result.runId),
      'A migration ledger entry differs from its approved balance.',
    );
    const member = db
      .prepare(
        'SELECT reset_version FROM xp_members WHERE guild_id=? AND user_id=?',
      )
      .get(guildId, row.user_id);
    assert.equal(row.reset_version, member.reset_version);
  }
  const sum = inputs.preview.entries.reduce(
    (total, entry) => total + BigInt(entry.transferMilli),
    0n,
  );
  assert.equal(result.totalMilli, sum.toString());
  assert.equal(result.totalXp, inputs.preview.summary.totalXp);
  assert.equal(result.targets, entries.size);
  assert.equal(result.xpTransferred, true);
  assert.equal(
    result.zeroXp,
    inputs.preview.entries.filter((entry) => entry.transferMilli === 0).length,
  );
  assert.equal(
    preservedStateHash(db, guildId, plan.epoch),
    result.preservedStateHash,
    'Unrelated data changed during the transfer.',
  );
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  return result;
}

export function transferExperience(
  db,
  inputs,
  plan,
  { actorId, runtimeStopped, timestamp = Date.now() },
) {
  assert.equal(
    runtimeStopped,
    true,
    'Stop the runtime before transferring balances.',
  );
  assert.match(actorId, /^\d{17,20}$/);
  assert.ok(Number.isSafeInteger(timestamp) && timestamp >= 0);
  db.exec('BEGIN IMMEDIATE');
  try {
    const guildId = assertExperienceMigrationInputs(db, inputs);
    if (transferMarker(db, guildId, plan.epoch)) {
      const previous = verifyExperienceTransfer(db, inputs, plan);
      db.exec('COMMIT');
      return { ...previous, alreadyTransferred: true };
    }

    const reset = verifyExperienceReset(db, inputs, plan);
    assert.ok(
      timestamp >= reset.cutoverAt,
      'The transfer clock predates the reset.',
    );
    const preserved = preservedStateHash(db, guildId, plan.epoch);
    const members = new Map(
      db
        .prepare('SELECT * FROM xp_members WHERE guild_id=?')
        .all(guildId)
        .map((member) => [member.user_id, member]),
    );
    const update =
      db.prepare(`UPDATE xp_members SET xp_milli=? WHERE guild_id=? AND user_id=?
      AND active=1 AND xp_milli=0 AND generation=? AND reset_version=?`);
    const insert =
      db.prepare(`INSERT INTO xp_ledger (guild_id,user_id,operation_key,kind,
      delta_milli,balance_after,reset_version,request_json,created_at)
      VALUES (?,?,?,'migration',?,?,?,?,?)`);
    for (const entry of inputs.preview.entries) {
      const member = members.get(entry.userId);
      assert.ok(
        member?.active === 1,
        'A migration target is no longer active.',
      );
      assert.equal(
        update.run(
          entry.transferMilli,
          guildId,
          entry.userId,
          member.generation,
          member.reset_version,
        ).changes,
        1,
      );
      insert.run(
        guildId,
        entry.userId,
        reset.runId,
        entry.transferMilli,
        entry.transferMilli,
        member.reset_version,
        ledgerDetails(inputs, entry, reset.runId),
        timestamp,
      );
    }
    const result = {
      runId: reset.runId,
      epoch: plan.epoch,
      cutoverAt: reset.cutoverAt,
      transferredAt: timestamp,
      planHash: migrationHash(JSON.stringify(plan)),
      snapshotHash: plan.snapshotHash,
      previewHash: plan.previewHash,
      approvedRoleDriftHash: plan.approvedRoleDriftHash,
      targets: inputs.preview.entries.length,
      zeroXp: inputs.preview.entries.filter(
        (entry) => entry.transferMilli === 0,
      ).length,
      totalXp: inputs.preview.summary.totalXp,
      totalMilli: inputs.preview.entries
        .reduce((total, entry) => total + BigInt(entry.transferMilli), 0n)
        .toString(),
      preservedStateHash: preserved,
      xpTransferred: true,
      nicknamesChanged: false,
      resumptionApproved: false,
    };
    db.prepare(
      "INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES (?,?,'migration.balances',?,?)",
    ).run(guildId, actorId, JSON.stringify(result), timestamp);
    verifyExperienceTransfer(db, inputs, plan);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function prepareExperienceResume(
  db,
  inputs,
  plan,
  {
    actorId,
    runtimeStopped,
    members,
    approvedRoles = new Map(),
    verificationHash,
    dashboardVersion,
    timestamp = Date.now(),
  },
) {
  assert.equal(
    runtimeStopped,
    true,
    'Stop the runtime before preparing resumption.',
  );
  assert.match(actorId, /^\d{17,20}$/);
  assert.match(verificationHash, /^[a-f0-9]{64}$/);
  assert.match(dashboardVersion, /^[a-f0-9]{16}$/);
  assert.ok(Number.isSafeInteger(timestamp) && timestamp >= 0);
  assert.ok(members instanceof Map);
  db.exec('BEGIN IMMEDIATE');
  try {
    const transfer = verifyExperienceTransfer(db, inputs, plan);
    assert.ok(timestamp >= transfer.transferredAt);
    const guildId = inputs.snapshot.guildId;
    const settings = inputs.settings.rows.find(
      (row) => row.section === 'nickname',
    );
    const nickname = JSON.parse(settings.value_json);
    assert.equal(
      [...members.values()].filter((member) => !member.user.bot).length,
      inputs.snapshot.members.length,
      'Discord membership changed before resumption.',
    );
    const insert = db.prepare(`INSERT INTO xp_nicknames
      (guild_id,user_id,original_nickname,base_name,applied_name,applied_prefix,generation,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`);
    let excluded = 0;
    for (const source of inputs.snapshot.members) {
      const member = members.get(source.userId);
      assert.equal(member?.user.id, source.userId);
      assertMigrationDiscordMember(
        source,
        member,
        approvedRoles.get(source.userId),
      );
      const isExcluded = nickname.excludedRoleIds.some((id) =>
        member.roles.includes(id),
      );
      if (isExcluded) excluded += 1;
      const legacyPrefix =
        source.classification === 'valid-prefix'
          ? /^\[lv\.\d+\]/i.exec(source.nickname)[0]
          : null;
      const base = legacyPrefix
        ? source.nickname.slice(legacyPrefix.length).replace(/^ /, '')
        : (member.nick ?? member.user.global_name ?? member.user.username);
      assert.ok(
        typeof base === 'string' && base.length > 0,
        'A nickname base is empty.',
      );
      const stored = db
        .prepare(
          'SELECT generation FROM xp_members WHERE guild_id=? AND user_id=?',
        )
        .get(guildId, source.userId);
      insert.run(
        guildId,
        source.userId,
        legacyPrefix && !isExcluded ? base : source.nickname,
        base,
        legacyPrefix ? source.nickname : null,
        legacyPrefix,
        stored.generation,
        timestamp,
      );
    }
    nickname.enabled = true;
    assert.equal(
      db
        .prepare(
          `UPDATE xp_settings SET version=version+1,value_json=?,updated_at=?,updated_by=?
           WHERE guild_id=? AND section='nickname' AND version=?`,
        )
        .run(
          JSON.stringify(nickname),
          timestamp,
          actorId,
          guildId,
          settings.version,
        ).changes,
      1,
    );
    db.prepare('INSERT INTO xp_nickname_sweeps (guild_id) VALUES (?)').run(
      guildId,
    );
    const result = {
      epoch: plan.epoch,
      cutoverAt: transfer.cutoverAt,
      preparedAt: timestamp,
      planHash: migrationHash(JSON.stringify(plan)),
      snapshotHash: inputs.snapshotHash,
      previewHash: inputs.previewHash,
      verificationHash,
      dashboardVersion,
      nicknameVersion: settings.version + 1,
      nicknameBases: inputs.snapshot.members.length,
      excludedNicknames: excluded,
      botStillPaused: true,
    };
    db.prepare(
      "INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES (?,?,'migration.resume',?,?)",
    ).run(guildId, actorId, JSON.stringify(result), timestamp);
    assert.equal(xpDataEpoch(db, guildId).pending, false);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
