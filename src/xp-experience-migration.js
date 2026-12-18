import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { xpForLevel } from './xp.js';
import { invalidateXpAuth } from './xp-api-maintenance.js';
import { xpDataEpoch } from './xp-data-epoch.js';

const configurationActions = [
  'settings',
  'product.save',
  'products.reorder',
  'bot.pause',
  'bot.resume',
];
const configurationAudit = `(action IN (${configurationActions.map((action) => `'${action}'`).join(',')}) OR action LIKE 'migration.%' OR action LIKE 'embed.%')`;
const personalTables = [
  'xp_attendance_archive',
  'xp_attendance_monthly',
  'xp_game_summary',
  'xp_gift_totals',
  'xp_quiz_sessions',
  'xp_quiz_rewards',
  'xp_quiz_hints',
  'xp_activity_summary',
  'xp_ledger_checkpoint',
  'xp_ledger_summary',
  'xp_audit_summary',
  'xp_attendance',
  'xp_attendance_summary',
  'xp_casino_quotes',
  'xp_daily',
  'xp_entitlements',
  'xp_forum_posts',
  'xp_forum_rewards',
  'xp_game_rounds',
  'xp_jobs',
  'xp_ledger',
  'xp_log_deliveries',
  'xp_message_receipts',
  'xp_nickname_sweeps',
  'xp_level_role_sweeps',
  'xp_nicknames',
  'xp_orders',
  'xp_pvp_matches',
  'xp_raffles',
  'xp_requests',
  'xp_timed_raffles',
  'xp_voice',
];
const preservedTables = new Set([
  'xp_embed_templates',
  'xp_embed_posts',
  'xp_embed_requests',
  'xp_history_policy',
  'xp_casino_bans',
  'xp_settings',
  'xp_products',
  'xp_runtime',
  'xp_guild_cleanup',
  'xp_member_names',
  'xp_auth_schema',
  'xp_auth_states',
  'xp_interaction_requests',
]);
const expectedTables = [
  ...personalTables,
  ...preservedTables,
  'xp_members',
  'xp_messages',
  'xp_raffle_entries',
  'xp_audit',
  'xp_auth_sessions',
  'xp_auth_refresh',
  'xp_auth_tokens',
  'xp_auth_codes',
].sort();

export const migrationHash = (value) =>
  createHash('sha256').update(value).digest('hex');
const same = (left, right, message) =>
  assert.ok(JSON.stringify(left) === JSON.stringify(right), message);
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;

export function assertMigrationDiscordMember(source, member, approvedRoleIds) {
  assert.ok(
    member &&
      !member.user.bot &&
      (member.nick ?? null) === source.nickname &&
      member.joined_at === source.joinedAt,
    'Discord membership or nickname changed; no reset was performed.',
  );
  const roles = (ids) => JSON.stringify([...ids].sort());
  assert.ok(
    roles(member.roles) === roles(source.roleIds) ||
      (approvedRoleIds && roles(member.roles) === roles(approvedRoleIds)),
    'Discord roles changed without approval; no reset was performed.',
  );
}

function hashRows(db, sql, ...args) {
  const hash = createHash('sha256');
  for (const row of db.prepare(sql).iterate(...args))
    hash.update(`${JSON.stringify(row)}\n`);
  return hash.digest('hex');
}

function membershipHash(db, guildId, resetOffset = 0) {
  return hashRows(
    db,
    `SELECT user_id, active, generation, joined_at,
       reset_version - ? AS reset_version
     FROM xp_members WHERE guild_id = ? ORDER BY user_id`,
    resetOffset,
    guildId,
  );
}

function preservationHashes(db, guildId, epoch) {
  return Object.fromEntries(
    expectedTables.map((table) => {
      if (preservedTables.has(table))
        return [table, hashRows(db, `SELECT * FROM ${table} ORDER BY rowid`)];
      let filter = 'guild_id != ?';
      if (table === 'xp_messages')
        filter = `NOT EXISTS (SELECT 1 FROM xp_message_receipts r
          WHERE r.message_id = t.message_id AND r.guild_id = ?)`;
      if (table === 'xp_raffle_entries')
        filter = `NOT EXISTS (SELECT 1 FROM xp_timed_raffles r
          WHERE r.id = t.raffle_id AND r.guild_id = ?)`;
      if (
        ['xp_auth_tokens', 'xp_auth_codes', 'xp_auth_refresh'].includes(table)
      )
        filter = `NOT EXISTS (SELECT 1 FROM xp_auth_sessions s
          WHERE s.session_hash = t.session_hash AND s.guild_id = ?)`;
      if (table === 'xp_audit')
        return [
          table,
          hashRows(
            db,
            `SELECT * FROM xp_audit WHERE guild_id != ? OR
             (${configurationAudit} AND NOT
               (action='migration.reset' AND json_extract(details_json,'$.epoch')=?))
             ORDER BY rowid`,
            guildId,
            epoch,
          ),
        ];
      return [
        table,
        hashRows(
          db,
          `SELECT * FROM ${table} t WHERE ${filter} ORDER BY rowid`,
          guildId,
        ),
      ];
    }),
  );
}

function assertInputs(db, inputs) {
  const { snapshot, preview, settings, snapshotHash, previewHash } = inputs;
  assert.match(snapshotHash, /^[a-f0-9]{64}$/);
  assert.match(previewHash, /^[a-f0-9]{64}$/);
  if (inputs.approvedRoleDriftHash !== undefined)
    assert.match(inputs.approvedRoleDriftHash, /^[a-f0-9]{64}$/);
  assert.equal(preview.snapshotHash, snapshotHash);
  assert.equal(preview.rounding, 'floor-additional-bonus-to-integer-XP');
  assert.equal(preview.bonusPercent, 90);
  const guildId = snapshot.guildId;
  assert.match(guildId, /^\d{17,20}$/);
  assert.equal(preview.guildId, guildId);
  assert.equal(settings.guildId, guildId);
  same(preview.formula, snapshot.formula, 'The frozen formula changed.');
  same(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'xp_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name),
    expectedTables,
    'Unexpected database tables; the reset inventory must be reviewed.',
  );
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 20);
  const runtime = db
    .prepare('SELECT guild_id,version FROM xp_runtime WHERE id=1')
    .get();
  assert.equal(runtime.guild_id, guildId);
  assert.equal(runtime.version, settings.runtimeVersion);
  same(
    db
      .prepare(
        'SELECT section,version,value_json FROM xp_settings WHERE guild_id=? ORDER BY section',
      )
      .all(guildId),
    settings.rows,
    'Server settings changed since the approved snapshot.',
  );
  const values = Object.fromEntries(
    settings.rows.map((row) => [row.section, JSON.parse(row.value_json)]),
  );
  assert.equal(values.bot.paused, true);
  assert.equal(values.nickname.enabled, false);
  same(
    values.activity.levelFormula,
    snapshot.formula,
    'The level formula changed.',
  );
  const sources = new Map(
    snapshot.members.map((member) => [member.userId, member]),
  );
  assert.equal(sources.size, snapshot.members.length);
  const seen = new Set();
  let total = 0n;
  for (const entry of preview.entries) {
    assert.ok(!seen.has(entry.userId), 'Duplicate migration target.');
    seen.add(entry.userId);
    const source = sources.get(entry.userId);
    assert.ok(source, 'Unexpected migration target.');
    let expected = 0n;
    if (source.classification === 'valid-prefix') {
      const match = /^\[lv\.(\d+)\]/i.exec(source.nickname);
      assert.ok(match, 'Invalid source level prefix.');
      assert.equal(Number(match[1]), source.level);
      const base = xpForLevel(source.level, snapshot.formula);
      const next = xpForLevel(source.level + 1, snapshot.formula);
      expected = BigInt(base) + (BigInt(next - base) * 90n) / 100n;
      assert.equal(entry.sourceLevel, source.level);
    } else {
      assert.equal(source.classification, 'no-prefix');
      assert.ok(!/^\s*\[\s*lv/i.test(source.nickname ?? ''));
      assert.equal(entry.sourceLevel, null);
    }
    assert.ok(expected * 1000n <= BigInt(Number.MAX_SAFE_INTEGER));
    assert.equal(BigInt(entry.transferXp), expected);
    assert.equal(BigInt(entry.transferMilli), expected * 1000n);
    total += expected;
  }
  assert.equal(seen.size, sources.size);
  assert.equal(preview.summary.targets, sources.size);
  assert.equal(total.toString(), preview.summary.totalXp);
  const active = db
    .prepare('SELECT user_id FROM xp_members WHERE guild_id=? AND active=1')
    .all(guildId);
  assert.equal(active.length, sources.size);
  assert.ok(
    active.every((row) => sources.has(row.user_id)),
    'The active membership changed.',
  );
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  return guildId;
}

export function planExperienceReset(db, inputs) {
  const guildId = assertInputs(db, inputs);
  for (const [table, filter] of [
    ['xp_casino_bans', "state != 'active'"],
    ['xp_orders', "state IN ('pending','processing','review')"],
    [
      'xp_pvp_matches',
      "state NOT IN ('completed','cancelled') OR notify_pending=1 OR animation_pending=1",
    ],
    [
      'xp_timed_raffles',
      "state IN ('announcing','active') OR notify_pending=1",
    ],
    ['xp_log_deliveries', 'delivered_at IS NULL'],
    ['xp_guild_cleanup', '1=1'],
  ])
    assert.equal(
      count(
        db,
        `SELECT count(*) n FROM ${table} WHERE guild_id=? AND (${filter})`,
        guildId,
      ),
      0,
      'Unfinished operations must be reviewed before resetting.',
    );
  return {
    formatVersion: 1,
    scope: 'current-guild-only',
    guildId,
    snapshotHash: inputs.snapshotHash,
    previewHash: inputs.previewHash,
    approvedRoleDriftHash: inputs.approvedRoleDriftHash ?? null,
    epoch: inputs.snapshotHash,
    membershipHash: membershipHash(db, guildId),
    preservationHashes: preservationHashes(db, guildId, inputs.snapshotHash),
    beforeDatabaseHash: migrationHash(
      JSON.stringify(
        expectedTables.map((table) => [
          table,
          hashRows(db, `SELECT * FROM ${table} ORDER BY rowid`),
        ]),
      ),
    ),
    schemaHash: hashRows(
      db,
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    ),
    membersToReset: count(
      db,
      'SELECT count(*) n FROM xp_members WHERE guild_id=?',
      guildId,
    ),
    migrationTargets: inputs.preview.summary.targets,
    plannedTransferXp: inputs.preview.summary.totalXp,
  };
}

export function verifyExperienceReset(db, inputs, plan) {
  const guildId = assertInputs(db, inputs);
  const migration = xpDataEpoch(db, guildId);
  assert.ok(
    migration?.pending,
    'This migration has already advanced or its reset marker is missing.',
  );
  assert.equal(migration.epoch, plan.epoch);
  assert.equal(plan.guildId, guildId);
  assert.equal(plan.snapshotHash, inputs.snapshotHash);
  assert.equal(plan.previewHash, inputs.previewHash);
  assert.equal(
    plan.approvedRoleDriftHash,
    inputs.approvedRoleDriftHash ?? null,
  );
  same(
    preservationHashes(db, guildId, plan.epoch),
    plan.preservationHashes,
    'Preserved records changed.',
  );
  assert.equal(
    hashRows(
      db,
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    ),
    plan.schemaHash,
  );
  assert.equal(membershipHash(db, guildId, 1), plan.membershipHash);
  assert.equal(
    count(
      db,
      `SELECT count(*) n FROM xp_members WHERE guild_id=? AND
      (xp_milli!=0 OR messages!=0 OR voice_ms!=0 OR last_message_at IS NOT NULL)`,
      guildId,
    ),
    0,
  );
  for (const table of personalTables)
    assert.equal(
      count(db, `SELECT count(*) n FROM ${table} WHERE guild_id=?`, guildId),
      0,
    );
  assert.equal(
    count(
      db,
      `SELECT count(*) n FROM xp_audit WHERE guild_id=? AND NOT ${configurationAudit}`,
      guildId,
    ),
    0,
  );
  assert.equal(
    count(
      db,
      'SELECT count(*) n FROM xp_auth_sessions WHERE guild_id=?',
      guildId,
    ),
    0,
  );
  const marker = db
    .prepare(
      "SELECT details_json FROM xp_audit WHERE guild_id=? AND action='migration.reset' ORDER BY id DESC LIMIT 1",
    )
    .get(guildId);
  assert.ok(marker, 'The reset execution record is missing.');
  const result = JSON.parse(marker.details_json);
  assert.equal(result.epoch, plan.epoch);
  assert.equal(result.approvedRoleDriftHash, plan.approvedRoleDriftHash);
  assert.equal(result.planHash, migrationHash(JSON.stringify(plan)));
  assert.equal(result.xpTransferred, false);
  return result;
}

export function resetExperience(
  db,
  inputs,
  plan,
  { actorId, runtimeStopped, timestamp = Date.now() },
) {
  assert.equal(runtimeStopped, true, 'Stop the runtime before resetting.');
  assert.match(actorId, /^\d{17,20}$/);
  assert.ok(Number.isSafeInteger(timestamp) && timestamp >= 0);
  db.exec('BEGIN IMMEDIATE');
  try {
    const guildId = assertInputs(db, inputs);
    const previous = db
      .prepare(
        "SELECT 1 FROM xp_audit WHERE guild_id=? AND action='migration.reset' AND json_extract(details_json,'$.epoch')=?",
      )
      .get(guildId, plan.epoch);
    if (previous) {
      const result = verifyExperienceReset(db, inputs, plan);
      db.exec('COMMIT');
      return { ...result, alreadyReset: true };
    }
    same(
      planExperienceReset(db, inputs),
      plan,
      'The approved reset plan is stale.',
    );
    db.prepare(
      `DELETE FROM xp_messages WHERE message_id IN
      (SELECT message_id FROM xp_message_receipts WHERE guild_id=?)`,
    ).run(guildId);
    db.prepare(
      `DELETE FROM xp_raffle_entries WHERE raffle_id IN
      (SELECT id FROM xp_timed_raffles WHERE guild_id=?)`,
    ).run(guildId);
    for (const table of personalTables)
      db.prepare(`DELETE FROM ${table} WHERE guild_id=?`).run(guildId);
    db.prepare(
      `DELETE FROM xp_audit WHERE guild_id=? AND NOT ${configurationAudit}`,
    ).run(guildId);
    const invalidatedAuth = invalidateXpAuth(db, guildId);
    const resetMembers = db
      .prepare(
        `UPDATE xp_members SET xp_milli=0, messages=0,
      voice_ms=0, last_message_at=NULL, reset_version=reset_version+1
      WHERE guild_id=?`,
      )
      .run(guildId).changes;
    assert.equal(resetMembers, plan.membersToReset);
    const result = {
      runId: `migration:${plan.epoch}`,
      epoch: plan.epoch,
      cutoverAt: timestamp,
      planHash: migrationHash(JSON.stringify(plan)),
      snapshotHash: plan.snapshotHash,
      previewHash: plan.previewHash,
      approvedRoleDriftHash: plan.approvedRoleDriftHash,
      scope: plan.scope,
      resetMembers,
      migrationTargets: plan.migrationTargets,
      plannedTransferXp: plan.plannedTransferXp,
      invalidatedAuth,
      xpTransferred: false,
      nicknameCacheRebuildRequired: true,
      resumptionApproved: false,
    };
    db.prepare(
      `INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at)
      VALUES (?,?,'migration.reset',?,?)`,
    ).run(guildId, actorId, JSON.stringify(result), timestamp);
    verifyExperienceReset(db, inputs, plan);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export {
  assertInputs as assertExperienceMigrationInputs,
  membershipHash as experienceMembershipHash,
};
