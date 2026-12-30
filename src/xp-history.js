import assert from 'node:assert/strict';
import { XpError } from './xp-errors.js';
import { dayKey } from './xp.js';

const DAY = 86400000;
export const HISTORY_RETENTION_MS = 30 * DAY;
export const AUDIT_RETENTION_MS = 180 * DAY;
export const HISTORY_BATCH_SIZE = 500;
export const HISTORY_BATCH_INTERVAL_MS = 60000;
const monthSql = "strftime('%Y-%m',created_at/1000,'unixepoch','+9 hours')";
const protectedUsers = `
  SELECT guild_id,user_id FROM xp_orders
    WHERE state IN ('pending','processing','review') AND created_at < ?
  UNION SELECT guild_id,creator_id FROM xp_pvp_matches
    WHERE state IN ('waiting','selection','draw') AND created_at < ?
  UNION SELECT guild_id,opponent_id FROM xp_pvp_matches
    WHERE state IN ('waiting','selection','draw') AND created_at < ?
  UNION SELECT guild_id,user_id FROM xp_rps_rounds
    WHERE state IN ('choosing','revealing','draw') AND created_at < ?
  UNION SELECT guild_id,user_id FROM xp_casino_bans
    WHERE state='removing' AND created_at < ?
  UNION SELECT guild_id,actor_id FROM xp_timed_raffles
    WHERE state IN ('announcing','active') AND created_at < ?`;

export function xpRequestIssuedAt(database, key, previousAt) {
  const stamped = /^(?:m:[a-f0-9]{64}:)?t:(\d{13}):[A-Za-z0-9_-]{1,64}$/.exec(
    key,
  );
  const snowflake =
    /^\d{17,20}$/.exec(key)?.[0] ?? /^shop:(\d{17,20}):/.exec(key)?.[1];
  return stamped
    ? Number(stamped[1])
    : snowflake
      ? Number((BigInt(snowflake) >> 22n) + 1420070400000n)
      : (previousAt ??
        (/^casino:[a-f0-9]{32}$/.test(key)
          ? database
              .prepare(
                'SELECT expires_at-600000 AS issued_at FROM xp_casino_quotes WHERE id=?',
              )
              .get(key.slice(7))?.issued_at
          : undefined));
}

export function assertXpRequestAge(database, key, timestamp, previousAt) {
  const issuedAt = xpRequestIssuedAt(database, key, previousAt);
  if (issuedAt !== undefined) {
    if (
      issuedAt <= timestamp - HISTORY_RETENTION_MS ||
      (/^(?:m:[a-f0-9]{64}:)?t:/.test(key) && issuedAt > timestamp + 300000)
    )
      throw new XpError('STALE_REQUEST');
    return;
  }
  const introducedAt = database
    .prepare('SELECT introduced_at FROM xp_history_policy WHERE id=1')
    .get().introduced_at;
  if (timestamp >= introducedAt + HISTORY_RETENTION_MS)
    throw new XpError('STALE_REQUEST');
}

function compact(database, table, ids, keys, values, select) {
  if (!ids.length) return;
  const columns = [...keys, ...values];
  const placeholders = ids.map(() => '?').join(',');
  database
    .prepare(
      `
      INSERT INTO ${table} (${columns.join(',')})
      ${select.replaceAll('$ids', placeholders)}
      ON CONFLICT (${keys.join(',')}) DO UPDATE SET
      ${values.map((key) => `${key}=${table}.${key}+excluded.${key}`).join(',')}
    `,
    )
    .run(...ids);
}

function remove(database, table, ids) {
  if (ids.length)
    database
      .prepare(`DELETE FROM ${table} WHERE rowid IN (${ids.map(() => '?')})`)
      .run(...ids);
}

export function archiveXpHistory(database, timestamp) {
  const cutoff = timestamp - HISTORY_RETENTION_MS;
  const protectedParams = Array(6).fill(cutoff);
  const protectedMembers = new Set(
    database
      .prepare(protectedUsers)
      .all(...protectedParams)
      .map((row) => `${row.guild_id}:${row.user_id}`),
  );
  const lastLedgerId = database
    .prepare('SELECT MAX(id) AS id FROM xp_ledger')
    .get().id;
  // Protected members must not consume the eligible-member batch.
  // DISTINCT otherwise favors the member index and scans the entire live ledger.
  const candidates = database
    .prepare(
      'SELECT DISTINCT guild_id,user_id FROM xp_ledger INDEXED BY xp_ledger_history WHERE created_at<? AND id<? LIMIT ?',
    )
    .all(cutoff, lastLedgerId ?? 0, HISTORY_BATCH_SIZE + protectedMembers.size);
  const ledger = [];
  for (const member of candidates) {
    if (protectedMembers.has(`${member.guild_id}:${member.user_id}`)) continue;
    const prefix = database
      .prepare(
        'SELECT * FROM xp_ledger WHERE guild_id=? AND user_id=? ORDER BY id LIMIT ?',
      )
      .all(member.guild_id, member.user_id, HISTORY_BATCH_SIZE - ledger.length);
    for (const row of prefix) {
      if (row.created_at >= cutoff || row.id === lastLedgerId) break;
      ledger.push(row);
    }
    if (ledger.length === HISTORY_BATCH_SIZE) break;
  }
  const checkpoints = new Map();
  for (const row of ledger) {
    const key = `${row.guild_id}:${row.user_id}`;
    let checkpoint = checkpoints.get(key);
    if (!checkpoint) {
      const saved = database
        .prepare(
          'SELECT * FROM xp_ledger_checkpoint WHERE guild_id=? AND user_id=?',
        )
        .get(row.guild_id, row.user_id);
      checkpoint = {
        guildId: row.guild_id,
        userId: row.user_id,
        lastId: saved?.last_id ?? 0,
        balance: BigInt(saved?.balance_milli ?? 0),
        count: saved?.transaction_count ?? 0,
      };
      checkpoints.set(key, checkpoint);
    }
    checkpoint.balance += BigInt(row.delta_milli);
    assert.ok(row.id > checkpoint.lastId, 'Ledger checkpoint order changed.');
    assert.equal(
      checkpoint.balance,
      BigInt(row.balance_after),
      'Ledger history cannot be compacted without a valid balance chain.',
    );
    checkpoint.lastId = row.id;
    checkpoint.count += 1;
  }
  for (const checkpoint of checkpoints.values())
    database
      .prepare(
        `
        INSERT INTO xp_ledger_checkpoint VALUES (?,?,?,?,?,?)
        ON CONFLICT(guild_id,user_id) DO UPDATE SET
          last_id=excluded.last_id,balance_milli=excluded.balance_milli,
          transaction_count=excluded.transaction_count,created_at=excluded.created_at
      `,
      )
      .run(
        checkpoint.guildId,
        checkpoint.userId,
        checkpoint.lastId,
        checkpoint.balance,
        checkpoint.count,
        timestamp,
      );
  const ledgerIds = ledger.map((row) => row.id);
  compact(
    database,
    'xp_ledger_summary',
    ledgerIds,
    ['guild_id', 'user_id', 'month', 'kind'],
    ['transaction_count', 'delta_milli'],
    `SELECT guild_id,user_id,${monthSql},kind,COUNT(*),SUM(delta_milli)
      FROM xp_ledger WHERE id IN ($ids) GROUP BY guild_id,user_id,${monthSql},kind`,
  );
  remove(database, 'xp_ledger', ledgerIds);
  const games = database
    .prepare(
      'SELECT id FROM xp_game_rounds WHERE created_at<? AND id<(SELECT MAX(id) FROM xp_game_rounds) ORDER BY created_at,id LIMIT ?',
    )
    .all(cutoff, HISTORY_BATCH_SIZE)
    .map((row) => row.id);
  compact(
    database,
    'xp_game_summary',
    games,
    ['guild_id', 'user_id', 'month', 'game'],
    ['round_count', 'wagered_xp', 'payout_milli'],
    `SELECT guild_id,user_id,${monthSql},game,COUNT(*),SUM(amount_xp),SUM(payout_milli)
      FROM xp_game_rounds WHERE id IN ($ids) GROUP BY guild_id,user_id,${monthSql},game`,
  );
  remove(database, 'xp_game_rounds', games);
  const days = database
    .prepare(
      'SELECT rowid AS archive_id FROM xp_daily WHERE day<? ORDER BY day LIMIT ?',
    )
    .all(dayKey(cutoff), HISTORY_BATCH_SIZE)
    .map((row) => row.archive_id);
  compact(
    database,
    'xp_activity_summary',
    days,
    ['guild_id', 'user_id', 'month'],
    ['xp_milli', 'messages', 'voice_ms'],
    `SELECT guild_id,user_id,substr(day,1,7),SUM(xp_milli),SUM(messages),SUM(voice_ms)
      FROM xp_daily WHERE rowid IN ($ids) GROUP BY guild_id,user_id,substr(day,1,7)`,
  );
  remove(database, 'xp_daily', days);
  const attendance = database
    .prepare(
      'SELECT rowid AS archive_id,* FROM xp_attendance WHERE day<? ORDER BY day LIMIT 50',
    )
    .all([dayKey(cutoff), `${dayKey(timestamp).slice(0, 7)}-01`].sort()[0]);
  const attendanceIds = attendance.map((row) => row.archive_id);
  const archivedAttendance = new Map();
  for (const row of attendance) {
    const key = `${row.guild_id}:${row.user_id}`;
    let saved = archivedAttendance.get(key);
    if (!saved) {
      saved = database
        .prepare(
          'SELECT * FROM xp_attendance_archive WHERE guild_id=? AND user_id=?',
        )
        .get(row.guild_id, row.user_id) ?? {
        guild_id: row.guild_id,
        user_id: row.user_id,
        total: 0,
        last_day: null,
        last_streak: 0,
        best_streak: 0,
      };
      archivedAttendance.set(key, saved);
    }
    assert.ok(
      saved.last_day === null || row.day > saved.last_day,
      'Archived attendance cannot be replayed.',
    );
    saved.last_streak =
      saved.last_day !== null &&
      Date.parse(row.day) - Date.parse(saved.last_day) === DAY
        ? saved.last_streak + 1
        : 1;
    saved.best_streak = Math.max(saved.best_streak, saved.last_streak);
    saved.last_day = row.day;
    saved.total += 1;
  }
  for (const saved of archivedAttendance.values())
    database
      .prepare(
        `INSERT INTO xp_attendance_archive VALUES (?,?,?,?,?,?)
      ON CONFLICT(guild_id,user_id) DO UPDATE SET total=excluded.total,
        last_day=excluded.last_day,last_streak=excluded.last_streak,best_streak=excluded.best_streak`,
      )
      .run(
        saved.guild_id,
        saved.user_id,
        saved.total,
        saved.last_day,
        saved.last_streak,
        saved.best_streak,
      );
  compact(
    database,
    'xp_attendance_monthly',
    attendanceIds,
    ['guild_id', 'user_id', 'month'],
    ['record_count'],
    `SELECT guild_id,user_id,substr(day,1,7),COUNT(*) FROM xp_attendance
      WHERE rowid IN ($ids) GROUP BY guild_id,user_id,substr(day,1,7)`,
  );
  remove(database, 'xp_attendance', attendanceIds);
  const audit = database
    .prepare(
      `
      SELECT id FROM xp_audit WHERE created_at<? AND action NOT IN
        ('settings','product.save','products.reorder','bot.pause','bot.resume','guild.change')
        AND action NOT LIKE 'migration.%'
        AND id<(SELECT MAX(id) FROM xp_audit) ORDER BY created_at,id LIMIT ?
    `,
    )
    .all(timestamp - AUDIT_RETENTION_MS, HISTORY_BATCH_SIZE)
    .map((row) => row.id);
  compact(
    database,
    'xp_audit_summary',
    audit,
    ['guild_id', 'month', 'action', 'level', 'source'],
    ['record_count'],
    `SELECT guild_id,${monthSql},action,
      CASE WHEN action LIKE 'diagnostic.%' THEN COALESCE(json_extract(details_json,'$.level'),'error') ELSE 'info' END,
      CASE WHEN action LIKE 'diagnostic.%' THEN COALESCE(json_extract(details_json,'$.source'),'runtime') ELSE 'audit' END,
      COUNT(*) FROM xp_audit WHERE id IN ($ids) GROUP BY 1,2,3,4,5`,
  );
  remove(database, 'xp_audit', audit);
  const snowflake = BigInt(Math.max(0, cutoff - 1420070400000)) << 22n;
  const filters = {
    xp_personal_role_creations: [
      "completed_at<? AND state IN ('completed','refunded','refund_forfeited')",
      cutoff,
    ],
    xp_personal_role_moves: [
      "completed_at<? AND state IN ('completed','refunded','refund_forfeited')",
      cutoff,
    ],
    xp_personal_role_notices: ["state='sent' AND notified_at<?", cutoff],
    xp_personal_role_welcomes: [
      "state IN ('sent','cancelled') AND finished_at<?",
      cutoff,
    ],
    xp_requests: ['created_at<?', cutoff],
    xp_jobs: ["created_at<? AND state IN ('completed','cancelled')", cutoff],
    xp_interaction_requests: ['created_at<?', cutoff],
    xp_messages: ['timestamp<?', cutoff],
    xp_message_receipts: ['CAST(message_id AS INTEGER)<?', snowflake],
  };
  const removed = {};
  for (const [table, [filter, value]] of Object.entries(filters)) {
    const ids = database
      .prepare(
        `SELECT rowid AS archive_id FROM ${table} WHERE ${filter} LIMIT ?`,
      )
      .all(value, HISTORY_BATCH_SIZE)
      .map((row) => row.archive_id);
    remove(database, table, ids);
    removed[table] = ids.length;
  }
  return {
    attendance: attendance.length,
    ledger: ledger.length,
    games: games.length,
    days: days.length,
    audit: audit.length,
    ...removed,
  };
}
