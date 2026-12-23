import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers';
import { syncBuiltinESMExports } from 'node:module';
import workerThreads from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { verifyXpLedger } from '../src/xp-api-maintenance.js';
import { readXpAudit, readXpAuditAsync } from '../src/xp-audit.js';
import {
  assertXpRequestAge,
  HISTORY_RETENTION_MS,
  AUDIT_RETENTION_MS,
  HISTORY_BATCH_SIZE,
} from '../src/xp-history.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { xpReply } from '../src/xp-bot.js';

const guild = '111111111111111111';
const user = '222222222222222222';
const other = '333333333333333333';
const day = 86400000;
describe('Compacted history and bounded retention', () => {
  let directory, file, store, now, economy;
  const db = () => store.database;
  const count = (table) =>
    db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const round = (
    at,
    wager = 10,
    payout = 12345,
    member = user,
    server = guild,
  ) =>
    db()
      .prepare(
        `INSERT INTO xp_game_rounds
      (guild_id,user_id,game,amount_xp,payout_milli,outcome,settings_version,snapshot_json,generation,created_at)
      VALUES (?,?,'slots',?,?,'test',0,'{}',1,?)`,
      )
      .run(server, member, wager, payout, at);
  const fund = (member, delta, at, key) =>
    store.transaction(() =>
      store.applyXp(guild, member, delta, {
        kind: 'adjust',
        key,
        timestamp: at,
      }),
    );
  const tick = () => store.pruneHistory(now);
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'xp-history-'));
    file = join(directory, 'xp.sqlite');
    store = new XpStore(file);
    now = Date.parse('2027-02-15T12:00:00+09:00');
    for (const id of [user, other, XP_OWNER_ID])
      store.activate(guild, id, now, 1);
    economy = new XpEconomy(store, {
      guildId: guild,
      clock: () => now,
      discord: {
        member: async (id) => ({
          userId: id,
          roleIds: [],
          bot: false,
          joinedAt: 1,
        }),
      },
    });
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('uses the age range index instead of scanning the member index when no ledger entries have expired', () => {
    fund(user, 1000, now - day, 'recent');
    const prepare = sinon.spy(db(), 'prepare');
    try {
      tick();
    } finally {
      prepare.restore();
    }
    const candidateSql = prepare
      .getCalls()
      .find((call) =>
        call.args[0].includes(
          'SELECT DISTINCT guild_id,user_id FROM xp_ledger',
        ),
      ).args[0];
    const plan = db()
      .prepare(`EXPLAIN QUERY PLAN ${candidateSql}`)
      .all(
        now - HISTORY_RETENTION_MS,
        Number.MAX_SAFE_INTEGER,
        HISTORY_BATCH_SIZE,
      );
    assert.ok(
      plan.some((row) =>
        row.detail.startsWith('SEARCH xp_ledger USING INDEX xp_ledger_history'),
      ),
      JSON.stringify(plan),
    );
    assert.equal(count('xp_ledger'), 1);
    assert.equal(store.member(guild, user).xp_milli, 1000);
  });

  it('preserves exact lifetime game totals, guild/member scope and weighted fractional profit after repeated compaction and reopening', () => {
    round(now - 90 * day, 10, 18801);
    round(now - 70 * day, 100, 19000);
    round(now - day, 20, 12000);
    round(now - 90 * day, 400, 1000, other);
    round(now - 90 * day, 600, 1234, user, 'foreign');
    round(now, 500, 2000, user, 'foreign');
    const own = store.gameRecords(guild, user);
    const all = store.gameRecords(guild);
    const foreign = store.gameRecords('foreign', user);
    tick();
    assert.deepEqual(store.gameRecords(guild, user), own);
    assert.deepEqual(store.gameRecords(guild), all);
    assert.deepEqual(store.gameRecords('foreign', user), foreign);
    assert.equal(count('xp_game_rounds'), 2);
    now += 60000;
    tick();
    assert.deepEqual(store.gameRecords(guild, user), own);
    store.close();
    store = new XpStore(file);
    assert.deepEqual(store.gameRecords(guild), all);
    assert.equal(
      store.gameRecords(guild, user, { days: 1, timestamp: now }).total
        .roundCount,
      0,
    );
  });

  it('keeps the exact cutoff and assigns monthly game summaries using Korean midnight', () => {
    round(Date.parse('2026-12-31T14:59:59.999Z'));
    round(Date.parse('2026-12-31T15:00:00Z'));
    round(now - HISTORY_RETENTION_MS - 1);
    round(now - HISTORY_RETENTION_MS);
    tick();
    assert.deepEqual(
      db()
        .prepare('SELECT month,round_count FROM xp_game_summary ORDER BY month')
        .all()
        .map((row) => ({ ...row })),
      [
        { month: '2026-12', round_count: 1 },
        { month: '2027-01', round_count: 2 },
      ],
    );
    assert.equal(count('xp_game_rounds'), 1);
  });

  it('combines archived and current activity without double counting members or altering current XP', () => {
    store.daily(guild, user, '2026-11-10', 1234, 10, 120001);
    store.daily(guild, user, '2027-02-15', 5678, 20, 120002);
    store.daily(guild, other, '2026-11-11', 1000, 1, 0);
    store.daily('foreign', user, '2026-11-10', 999999, 9999, 9999);
    const before = store.stats(guild, null, null, now);
    const profile = store.profile(guild, user);
    tick();
    assert.deepEqual(store.stats(guild, null, null, now), before);
    assert.deepEqual(
      { ...store.stats(guild, user, null, now) },
      {
        messages: 30,
        voiceMs: 240003,
        earnedXp: 7,
        participants: 1,
      },
    );
    assert.equal(store.stats(guild, user, 1, now).messages, 20);
    assert.deepEqual(store.profile(guild, user), profile);
    const reply = xpReply(
      store,
      {
        guildId: guild,
        commandName: '통계',
        user: { id: user },
        options: {
          getInteger: () => null,
          getBoolean: () => true,
          getUser: () => null,
        },
      },
      now,
    );
    assert.match(reply.embeds[0].title, /전체 기간/);
    assert.throws(
      () =>
        xpReply(
          store,
          {
            guildId: guild,
            commandName: '통계',
            user: { id: user },
            options: {
              getInteger: () => 7,
              getBoolean: () => true,
              getUser: () => null,
            },
          },
          now,
        ),
      { code: 'INVALID_STATS_OPTIONS' },
    );
  });

  it('preserves ledger balances, reset/refund history and offline verification across checkpoints and new writes', () => {
    fund(user, 1234567, now - 100 * day, 'old');
    fund(user, -4567, now - 90 * day, 'spend');
    fund(other, 1, now, 'anchor');
    const before = verifyXpLedger(db());
    tick();
    assert.equal(count('xp_ledger'), 1);
    assert.equal(store.member(guild, user).xp_milli, 1230000);
    assert.deepEqual(verifyXpLedger(db()), before);
    fund(user, -1000, now, 'new');
    assert.equal(verifyXpLedger(db()).valid, true);
    assert.ok(db().prepare('SELECT MAX(id) AS id FROM xp_ledger').get().id > 2);
    store.leave(guild, user, now + 1);
    store.activate(guild, user, now + 2, 2);
    store.refundXp(guild, user, 1000, 'late-refund', 0, now + 3);
    assert.equal(verifyXpLedger(db()).valid, true);
  });

  it('rolls back summaries, checkpoints and deletions together when any later aggregation fails', () => {
    fund(user, 1000, now - 100 * day, 'old');
    fund(other, 1, now, 'anchor');
    round(now - 90 * day);
    round(now);
    db().exec(`CREATE TRIGGER reject_summary BEFORE INSERT ON xp_game_summary
      BEGIN SELECT RAISE(ABORT,'summary unavailable'); END`);
    assert.throws(tick, /summary unavailable/);
    assert.equal(count('xp_ledger_checkpoint'), 0);
    assert.equal(count('xp_ledger_summary'), 0);
    assert.equal(count('xp_ledger'), 2);
    assert.equal(count('xp_game_rounds'), 2);
    db().exec('DROP TRIGGER reject_summary');
    tick();
    assert.equal(count('xp_ledger_checkpoint'), 1);
    assert.equal(count('xp_game_summary'), 1);
    assert.equal(verifyXpLedger(db()).valid, true);
  });

  it('refuses to hide corrupted historical balances and retains out-of-order ledger prefixes', () => {
    fund(user, 1000, now - 90 * day, 'old');
    fund(user, 1000, now - 80 * day, 'old2');
    fund(other, 1, now, 'anchor');
    db().exec('UPDATE xp_ledger SET balance_after=999 WHERE id=1');
    assert.throws(tick, /balance chain/);
    assert.equal(count('xp_ledger_checkpoint'), 0);
    db().exec('UPDATE xp_ledger SET balance_after=1000 WHERE id=1');
    db().prepare('UPDATE xp_ledger SET created_at=? WHERE id=1').run(now);
    tick();
    assert.equal(count('xp_ledger_checkpoint'), 0);
    assert.equal(verifyXpLedger(db()).valid, true);
  });

  it('retains financial evidence for month-old unfinished orders until completion', () => {
    fund(user, 1000, now - 90 * day, 'old');
    fund(other, 1, now, 'anchor');
    db()
      .prepare(
        `INSERT INTO xp_orders
      (guild_id,user_id,product_id,product_version,snapshot_json,role_id,amount_milli,generation,reset_version,state,available_at,created_at,updated_at)
      VALUES (?,?,1,1,'{}','role',1000,1,0,'review',0,?,?)`,
      )
      .run(guild, user, now - 60 * day, now);
    tick();
    assert.equal(count('xp_ledger_checkpoint'), 0);
    assert.equal(count('xp_orders'), 1);
    db().exec("UPDATE xp_orders SET state='completed'");
    now += 60000;
    tick();
    assert.equal(count('xp_ledger_checkpoint'), 1);
    assert.equal(verifyXpLedger(db()).valid, true);
  });

  it('does not let a full batch of protected members starve eligible ledger compaction', () => {
    const order = db().prepare(`INSERT INTO xp_orders
      (guild_id,user_id,product_id,product_version,snapshot_json,role_id,amount_milli,
       generation,reset_version,state,available_at,created_at,updated_at)
      VALUES (?,?,1,1,'{}','role',1000,1,0,'review',0,?,?)`);
    for (let index = 0; index < HISTORY_BATCH_SIZE; index++) {
      const member = String(100000000000000000n + BigInt(index));
      store.activate(guild, member, now, 1);
      fund(member, 1000, now - 90 * day, `protected-${index}`);
      order.run(guild, member, now - 60 * day, now);
    }
    fund(user, 2000, now - 80 * day, 'eligible');
    fund(other, 1, now, 'anchor');
    tick();
    assert.equal(count('xp_ledger_checkpoint'), 1);
    assert.equal(
      db()
        .prepare(
          'SELECT balance_milli FROM xp_ledger_checkpoint WHERE user_id=?',
        )
        .get(user).balance_milli,
      2000,
    );
    assert.equal(count('xp_ledger'), HISTORY_BATCH_SIZE + 1);
    assert.equal(count('xp_orders'), HISTORY_BATCH_SIZE);
    assert.equal(verifyXpLedger(db()).valid, true);
  });

  it('expires original stamped requests even after their ledger and idempotency rows are compacted', async () => {
    const input = {
      userId: user,
      amount: 10,
      operation: 'add',
      reason: 'test',
      key: `t:${now}:request`,
    };
    const first = await economy.execute('xp.adjust', XP_OWNER_ID, input);
    assert.deepEqual(
      await economy.execute('xp.adjust', XP_OWNER_ID, input),
      first,
    );
    now += 31 * day;
    fund(other, 1, now, 'anchor');
    tick();
    const balance = store.member(guild, user).xp_milli;
    await assert.rejects(economy.execute('xp.adjust', XP_OWNER_ID, input), {
      code: 'STALE_REQUEST',
    });
    assert.equal(store.member(guild, user).xp_milli, balance);
    assert.equal(verifyXpLedger(db()).valid, true);
  });

  it('uses bounded compatibility for legacy keys and rejects expired or future-dated stamped keys', () => {
    db().prepare('UPDATE xp_history_policy SET introduced_at=?').run(now);
    assertXpRequestAge(db(), 'legacy', now);
    assert.throws(() => assertXpRequestAge(db(), 'legacy', now + 30 * day), {
      code: 'STALE_REQUEST',
    });
    assertXpRequestAge(db(), 'legacy', now + 31 * day, now + day + 1);
    assert.throws(
      () => assertXpRequestAge(db(), `t:${now - 30 * day}:old`, now),
      { code: 'STALE_REQUEST' },
    );
    assert.throws(
      () => assertXpRequestAge(db(), `t:${now + 300001}:future`, now),
      { code: 'STALE_REQUEST' },
    );
    const id = String(BigInt(now - 30 * day - 1420070400000) << 22n);
    assert.throws(() => assertXpRequestAge(db(), id, now), {
      code: 'STALE_REQUEST',
    });
  });

  it('retains 180-day audit boundaries and permanent configuration metadata while exposing older monthly counts', () => {
    const add = db().prepare(
      'INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
    );
    add.run(
      guild,
      user,
      'diagnostic.game',
      '{"level":"warning","source":"game"}',
      now - AUDIT_RETENTION_MS - 1,
    );
    add.run(guild, user, 'purchase', '{}', now - AUDIT_RETENTION_MS);
    add.run(
      guild,
      user,
      'migration.resume',
      '{"epoch":"retained"}',
      now - 300 * day,
    );
    add.run(guild, user, 'settings', '{}', now - 300 * day);
    add.run(guild, user, 'purchase', '{}', now);
    tick();
    assert.equal(count('xp_audit'), 4);
    assert.equal(count('xp_audit_summary'), 1);
    const result = readXpAudit(
      store,
      guild,
      new URL('https://test.invalid/api/audit'),
    );
    assert.equal(result.total, 4);
    assert.equal(result.archived[0].count, 1);
  });

  it('preserves recipient gift totals through audit compaction and database reopening', async () => {
    fund(user, 1000000, now, 'gift-funds');
    await economy.execute('gift.send', user, {
      userId: other,
      amount: 100,
      key: `t:${now}:gift-total`,
    });
    now += 181 * day;
    db()
      .prepare(
        "INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,'settings','{}',?)",
      )
      .run(guild, user, now);
    tick();
    assert.equal(
      db()
        .prepare("SELECT COUNT(*) AS n FROM xp_audit WHERE action='gift'")
        .get().n,
      0,
    );
    const reopened = new XpStore(file);
    try {
      assert.deepEqual(reopened.giftRecords(guild, user), {
        totalXp: 100,
        page: 1,
        pages: 1,
        recipients: [{ userId: other, amountXp: 100 }],
      });
    } finally {
      reopened.close();
    }
  });

  it('bounds each sweep and continues without losing totals', () => {
    store.transaction(() => {
      for (let index = 0; index < 1200; index++) round(now - 90 * day, 1, 1000);
      round(now);
    });
    tick();
    assert.equal(count('xp_game_rounds'), 701);
    now += 60000;
    tick();
    assert.equal(count('xp_game_rounds'), 201);
    now += 60000;
    tick();
    assert.equal(count('xp_game_rounds'), 1);
    assert.equal(store.gameRecords(guild, user).total.roundCount, 1201);
  });

  it('runs file-backed audit searches without blocking the event loop and surfaces invalid queries', async () => {
    db()
      .prepare(
        'INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
      )
      .run(guild, user, 'purchase', '{}', now);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const pending = readXpAuditAsync(
        store,
        guild,
        new URL('https://test.invalid/api/audit'),
      );
      await assert.rejects(
        readXpAuditAsync(
          store,
          guild,
          new URL('https://test.invalid/api/audit'),
        ),
        { code: 'AUDIT_BUSY' },
      );
      const result = await pending;
      assert.equal(result.total, 1);
      assert.ok(ticks > 0);
      await assert.rejects(
        readXpAuditAsync(
          store,
          guild,
          new URL('https://test.invalid/api/audit?unknown=1'),
        ),
        { code: 'INVALID_REQUEST' },
      );
    } finally {
      clearInterval(timer);
    }
  });

  it('compacts attendance while preserving lifetime counts, best/current streaks, current calendar and subsequent awards', () => {
    store.transaction(() => {
      for (let offset = 90; offset >= 1; offset--)
        store.awardAttendance(guild, user, now - offset * day);
    });
    const profile = store.attendanceProfile(guild, user, now);
    const calendar = store.attendanceCalendar(guild, user, now);
    const balance = store.profile(guild, user);
    tick();
    now += 60000;
    tick();
    assert.deepEqual(store.attendanceProfile(guild, user, now), profile);
    assert.deepEqual(store.attendanceCalendar(guild, user, now), calendar);
    assert.deepEqual(store.profile(guild, user), balance);
    assert.ok(count('xp_attendance') <= 31);
    const monthly = db()
      .prepare('SELECT SUM(record_count) AS n FROM xp_attendance_monthly')
      .get().n;
    assert.equal(monthly + count('xp_attendance'), 90);
    store.transaction(() => store.awardAttendance(guild, user, now));
    assert.equal(store.attendanceProfile(guild, user, now).total, 91);
    assert.equal(store.attendanceCalendar(guild, user, now).best, 91);
    assert.throws(
      () =>
        store.transaction(() =>
          store.awardAttendance(guild, user, now - 60 * day),
        ),
      { code: 'STALE_REQUEST' },
    );
    assert.equal(verifyXpLedger(db()).valid, true);
  });
  it('releases audit worker admission after constructor and termination errors', async () => {
    const OriginalWorker = workerThreads.Worker;
    const url = new URL('https://test.invalid/api/audit');
    try {
      workerThreads.Worker = class {
        constructor() {
          throw new Error('constructor failed');
        }
      };
      syncBuiltinESMExports();
      await assert.rejects(
        readXpAuditAsync(store, guild, url),
        /constructor failed/,
      );
      workerThreads.Worker = class extends EventEmitter {
        constructor() {
          super();
          setImmediate(() => this.emit('message', { value: { total: 0 } }));
        }
        async terminate() {
          throw new Error('termination failed');
        }
      };
      syncBuiltinESMExports();
      await assert.rejects(
        readXpAuditAsync(store, guild, url),
        /termination failed/,
      );
    } finally {
      workerThreads.Worker = OriginalWorker;
      syncBuiltinESMExports();
    }
    assert.equal((await readXpAuditAsync(store, guild, url)).total, 0);
  });

  it('preserves attendance streak breaks across the compacted boundary', () => {
    store.transaction(() => {
      for (let offset = 90; offset >= 1; offset--)
        if (offset !== 31)
          store.awardAttendance(guild, user, now - offset * day);
    });
    const profile = store.attendanceProfile(guild, user, now);
    tick();
    now += 60000;
    tick();
    assert.deepEqual(store.attendanceProfile(guild, user, now), profile);
    assert.equal(store.attendanceCalendar(guild, user, now).best, 59);
    assert.equal(store.attendanceProfile(guild, user, now).streak, 30);
  });

  it('rejects corrupted monthly ledger totals, checkpoint counts and orphaned summaries during restore verification', () => {
    fund(user, 1000, now - 60 * day, 'old');
    fund(user, 1, now, 'fresh');
    tick();
    assert.equal(verifyXpLedger(db()).valid, true);
    db()
      .prepare('UPDATE xp_ledger_summary SET delta_milli=delta_milli+1')
      .run();
    assert.equal(verifyXpLedger(db()).valid, false);
    db()
      .prepare('UPDATE xp_ledger_summary SET delta_milli=delta_milli-1')
      .run();
    db()
      .prepare(
        'UPDATE xp_ledger_checkpoint SET transaction_count=transaction_count+1',
      )
      .run();
    assert.equal(verifyXpLedger(db()).valid, false);
    db()
      .prepare(
        'UPDATE xp_ledger_checkpoint SET transaction_count=transaction_count-1',
      )
      .run();
    db()
      .prepare(
        "INSERT INTO xp_ledger_summary VALUES ('foreign','absent','2026-01','adjust',1,1)",
      )
      .run();
    assert.equal(verifyXpLedger(db()).orphanedTransactions, 1);
    assert.equal(verifyXpLedger(db()).valid, false);
  });

  it('terminates a timed-out audit worker and permits the next search', async function () {
    this.timeout(5000);
    const OriginalWorker = workerThreads.Worker;
    let terminated = false;
    try {
      workerThreads.Worker = class extends EventEmitter {
        async terminate() {
          terminated = true;
        }
      };
      syncBuiltinESMExports();
      await assert.rejects(
        readXpAuditAsync(
          store,
          guild,
          new URL('https://test.invalid/api/audit'),
        ),
        { code: 'AUDIT_TIMEOUT' },
      );
      assert.equal(terminated, true);
    } finally {
      workerThreads.Worker = OriginalWorker;
      syncBuiltinESMExports();
    }
    assert.equal(
      (
        await readXpAuditAsync(
          store,
          guild,
          new URL('https://test.invalid/api/audit'),
        )
      ).total,
      0,
    );
  });
});
