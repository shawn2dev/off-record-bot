import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HISTORY_RETENTION_MS,
  LEVEL_JOB_DELAY_MS,
  XpStore,
} from '../src/xp-store.js';
import { XpTracker } from '../src/xp-tracker.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { verifyXpLedger } from '../src/xp-api-maintenance.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { attendancePhase } from '../src/xp-attendance-image.js';
import { handleXpInteraction, xpRankingReply, xpReply } from '../src/xp-bot.js';

const owner = { userId: XP_OWNER_ID, roleIds: [] };
const day = (value) => Date.parse(`${value}T03:00:00Z`);

function ledgerTotal(store, guildId = 'guild', userId = 'user') {
  return store.database
    .prepare(
      `
    SELECT COALESCE(SUM(delta_milli), 0) AS total FROM xp_ledger
    WHERE guild_id = ? AND user_id = ?
  `,
    )
    .get(guildId, userId).total;
}

describe('XP settings, ledger and lifecycle', () => {
  let store;
  beforeEach(() => {
    store = new XpStore(':memory:');
  });
  afterEach(() => {
    store.close();
  });

  it('rounds all legacy balances exactly once without rewriting the original ledger', () => {
    const values = [1, 499, 500, 501, 1499, 1500, 1501, 2000];
    for (const [index, value] of values.entries()) {
      const id = `round-${index}`;
      store.activate('guild', id, 0, 1);
      store.transaction(() =>
        store.applyXp('guild', id, 1000, {
          kind: 'adjust',
          key: 'old',
          timestamp: 0,
        }),
      );
      store.database
        .prepare('UPDATE xp_members SET xp_milli=?,active=? WHERE user_id=?')
        .run(value, index % 2, id);
      store.database
        .prepare(
          'UPDATE xp_ledger SET delta_milli=?,balance_after=? WHERE user_id=?',
        )
        .run(value, value, id);
    }
    const original = store.database
      .prepare('SELECT * FROM xp_ledger ORDER BY id')
      .all();
    store.database.exec('PRAGMA user_version=16');
    migrateXpDatabase(store.database);
    expect(
      store.database
        .prepare("SELECT * FROM xp_ledger WHERE kind!='rounding' ORDER BY id")
        .all(),
    ).to.deep.equal(original);
    expect(
      store.database
        .prepare('SELECT xp_milli FROM xp_members ORDER BY user_id')
        .all()
        .map((row) => row.xp_milli),
    ).to.deep.equal(values.map((value) => Math.round(value / 1000) * 1000));
    expect(verifyXpLedger(store.database).valid).to.equal(true);
    const count = store.database
      .prepare('SELECT COUNT(*) AS n FROM xp_ledger')
      .get().n;
    migrateXpDatabase(store.database);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get().n,
    ).to.equal(count);
  });

  it('rolls back balance rounding and its ledger when synchronization fails', () => {
    store.activate('guild', 'user', 0, 1);
    store.transaction(() =>
      store.applyXp('guild', 'user', 1000, {
        kind: 'adjust',
        key: 'old',
        timestamp: 0,
      }),
    );
    store.database.exec(`UPDATE xp_members SET xp_milli=1500;
      UPDATE xp_ledger SET delta_milli=1500,balance_after=1500;
      PRAGMA user_version=16;`);
    expect(() =>
      migrateXpDatabase(store.database, () => {
        throw new Error('synchronization failed');
      }),
    ).to.throw('synchronization failed');
    expect(store.member('guild', 'user').xp_milli).to.equal(1500);
    expect(
      store.database.prepare('PRAGMA user_version').get().user_version,
    ).to.equal(16);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get().n,
    ).to.equal(1);
  });

  it('preserves archived ledger checkpoints when rounding legacy balances', () => {
    store.activate('guild', 'user', 0, 1);
    store.activate('guild', 'anchor', 0, 1);
    const now = Date.now();
    store.transaction(() => {
      store.applyXp('guild', 'user', 1000, {
        kind: 'adjust',
        key: 'old',
        timestamp: now - 40 * 86400000,
      });
      store.applyXp('guild', 'anchor', 1000, {
        kind: 'adjust',
        key: 'anchor',
        timestamp: now,
      });
    });
    store.database
      .exec(`UPDATE xp_members SET xp_milli=1499 WHERE user_id='user';
      UPDATE xp_ledger SET delta_milli=1499,balance_after=1499 WHERE user_id='user';`);
    store.pruneHistory(now);
    store.database.exec('PRAGMA user_version=16');
    migrateXpDatabase(store.database);
    expect(store.member('guild', 'user').xp_milli).to.equal(1000);
    expect(
      store.database
        .prepare('SELECT balance_milli FROM xp_ledger_checkpoint')
        .get().balance_milli,
    ).to.equal(1499);
    expect(verifyXpLedger(store.database).valid).to.equal(true);
  });

  it('queues level synchronization when startup rounding crosses a level threshold', () => {
    const directory = mkdtempSync(join(tmpdir(), 'xp-integer-migration-'));
    const filename = join(directory, 'xp.sqlite');
    let legacy = new XpStore(filename);
    let upgraded;
    try {
      legacy.activate('guild', 'user', 0, 1);
      legacy.transaction(() =>
        legacy.applyXp('guild', 'user', 1000, {
          kind: 'adjust',
          key: 'old',
          timestamp: 0,
        }),
      );
      legacy.database.exec(`UPDATE xp_members SET xp_milli=31500;
        UPDATE xp_ledger SET delta_milli=31500,balance_after=31500;
        DELETE FROM xp_jobs; PRAGMA user_version=16;`);
      legacy.close();
      legacy = null;
      upgraded = new XpStore(filename);
      expect(upgraded.profile('guild', 'user')).to.include({
        xp: 32,
        level: 1,
      });
      expect(
        upgraded.database
          .prepare(
            "SELECT COUNT(*) AS n FROM xp_jobs WHERE kind='nickname' AND state='pending'",
          )
          .get().n,
      ).to.equal(1);
      expect(verifyXpLedger(upgraded.database).valid).to.equal(true);
    } finally {
      legacy?.close();
      upgraded?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses isolated defaults without inserting settings on reads', () => {
    const settings = store.settings('guild', 'attendance');
    expect(settings).to.deep.equal({ version: 0, value: { rewardXp: 500 } });
    settings.value.rewardXp = 1;
    expect(store.settings('guild', 'attendance').value.rewardXp).to.equal(500);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_settings').get().n,
    ).to.equal(0);
    expect(() => store.settings('guild', 'constructor')).to.throw(
      'INVALID_SETTINGS',
    );
  });

  it('rolls back a settings change when its audit cannot be saved', () => {
    store.database.exec(`
      CREATE TRIGGER reject_xp_audit BEFORE INSERT ON xp_audit
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `);
    expect(() =>
      store.updateSettings('guild', 'attendance', { rewardXp: 1 }, 0, owner, 0),
    ).to.throw('audit unavailable');
    expect(store.settings('guild', 'attendance')).to.deep.equal({
      version: 0,
      value: { rewardXp: 500 },
    });
  });

  it('rolls back an award if its durable level-change job cannot be persisted', () => {
    store.database.exec(`
      CREATE TRIGGER reject_xp_jobs BEFORE INSERT ON xp_jobs
      BEGIN SELECT RAISE(ABORT, 'job unavailable'); END;
    `);
    expect(() => store.checkIn('guild', 'user', 0)).to.throw('job unavailable');
    for (const table of [
      'xp_members',
      'xp_ledger',
      'xp_attendance',
      'xp_daily',
    ]) {
      expect(
        store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      ).to.equal(0);
    }
  });

  it('keeps duplicate transaction response shapes identical to the original response', () => {
    store.activate('guild', 'user', 0);
    const first = store.refundXp('guild', 'user', 1000, 'same-refund', 0, 0);
    const duplicate = store.refundXp(
      'guild',
      'user',
      1000,
      'same-refund',
      0,
      1,
    );
    expect(duplicate).to.deep.equal({ ...first, duplicate: true });
    expect(ledgerTotal(store)).to.equal(1000);
  });

  it('rejects stale reset versions and membership generations before awarding XP', () => {
    store.activate('guild', 'user', 0);
    store.leave('guild', 'user', 1);
    store.activate('guild', 'user', 2);
    for (const options of [
      { expectedGeneration: 1 },
      { expectedResetVersion: 0 },
    ]) {
      expect(() =>
        store.transaction(() =>
          store.applyXp('guild', 'user', 1000, {
            key: 'late-award',
            kind: 'voice',
            timestamp: 3,
            ...options,
          }),
        ),
      ).to.throw('STALE_MEMBER');
    }
    expect(ledgerTotal(store)).to.equal(0);
  });

  it('collapses rapid level changes into one delayed nickname job', () => {
    store.activate('guild', 'user', 0);
    expect(store.claimJob('guild', 0)).not.to.equal(null);
    const apply = (delta, key, timestamp) =>
      store.transaction(() =>
        store.applyXp('guild', 'user', delta, {
          key,
          kind: 'adjust',
          timestamp,
        }),
      );
    apply(10000000, 'up', 1000);
    apply(-10000000, 'down', 5000);
    const pending = store.database
      .prepare(
        "SELECT available_at FROM xp_jobs WHERE kind = 'nickname' AND state = 'pending'",
      )
      .all();
    expect(pending).to.deep.equal([
      { available_at: 5000 + LEVEL_JOB_DELAY_MS },
    ]);
    expect(store.claimJob('guild', LEVEL_JOB_DELAY_MS)).to.equal(null);
    expect(store.claimJob('guild', 5000 + LEVEL_JOB_DELAY_MS)).not.to.equal(
      null,
    );
  });

  it('prunes finished history older than the retention window in minute-spaced batches', () => {
    const day = 86400000;
    const now = 1800000000000;
    const old = now - HISTORY_RETENTION_MS - day;
    const snowflakeAt = (ms) => String(BigInt(ms - 1420070400000) << 22n);
    const db = store.database;
    const insertRequest = db.prepare(
      "INSERT INTO xp_requests (guild_id, user_id, action, request_key, fingerprint, response_json, created_at) VALUES ('guild', 'user', 'a', ?, 'f', '{}', ?)",
    );
    insertRequest.run('old', old);
    insertRequest.run('new', now - day);
    const insertJob = db.prepare(
      "INSERT INTO xp_jobs (guild_id, user_id, kind, generation, reset_version, state, available_at, created_at) VALUES ('guild', 'user', 'nickname', 1, 0, ?, 0, ?)",
    );
    insertJob.run('completed', old);
    insertJob.run('review', old);
    insertJob.run('completed', now - day);
    const insertReceipt = db.prepare(
      "INSERT INTO xp_message_receipts (message_id, guild_id, user_id) VALUES (?, 'guild', 'user')",
    );
    insertReceipt.run(snowflakeAt(old));
    insertReceipt.run(snowflakeAt(now - day));

    store.pruneHistory(now);
    const keys = (sql) =>
      db
        .prepare(sql)
        .all()
        .map((row) => row.k);
    expect(keys('SELECT request_key AS k FROM xp_requests')).to.deep.equal([
      'new',
    ]);
    expect(keys('SELECT state AS k FROM xp_jobs ORDER BY id')).to.deep.equal([
      'review',
      'completed',
    ]);
    expect(
      keys('SELECT message_id AS k FROM xp_message_receipts'),
    ).to.deep.equal([snowflakeAt(now - day)]);

    insertRequest.run('again', old);
    store.pruneHistory(now + 59000);
    expect(keys('SELECT request_key AS k FROM xp_requests')).to.have.length(2);
    store.pruneHistory(now + 60000);
    expect(keys('SELECT request_key AS k FROM xp_requests')).to.deep.equal([
      'new',
    ]);
  });

  it('does not regress a known join timestamp or reactivate stale membership snapshots', () => {
    store.activate('guild', 'user', 100, 100);
    store.attendance('guild', 'user', 100);
    store.activate('guild', 'user', 101, 50);
    expect(store.member('guild', 'user').joined_at).to.equal(100);
    store.activate('guild', 'user', 102, 100);
    expect(store.profile('guild', 'user').xp).to.equal(500);
    store.leave('guild', 'user', 103);
    expect(() => store.activate('guild', 'user', 104, 100)).to.throw(
      'STALE_MEMBER',
    );
    expect(store.member('guild', 'user').active).to.equal(0);
  });

  it('returns the persisted job lease and stops reclaiming after three crashed workers', () => {
    store.activate('guild', 'user', 0);
    for (let timestamp = 0; timestamp < 3; timestamp += 1) {
      const job = store.claimJob('guild', timestamp, 1);
      expect(job.claimed_until).to.equal(timestamp + 1);
      expect(job.attempts).to.equal(timestamp + 1);
    }
    expect(store.claimJob('guild', 3)).to.equal(null);
    expect(
      store.database.prepare('SELECT state FROM xp_jobs').get().state,
    ).to.equal('review');
    expect(() => store.claimJob('guild', Number.MAX_SAFE_INTEGER, 1)).to.throw(
      'INVALID_JOB',
    );
  });

  it('atomically versions settings and audits without overwriting concurrent changes', () => {
    store.updateSettings('guild', 'attendance', { rewardXp: 750 }, 0, owner, 1);
    expect(() =>
      store.updateSettings(
        'guild',
        'attendance',
        { rewardXp: 100 },
        0,
        owner,
        2,
      ),
    ).to.throw('SETTINGS_CONFLICT');
    expect(store.settings('guild', 'attendance')).to.deep.equal({
      version: 1,
      value: { rewardXp: 750 },
    });
    expect(store.settings('other', 'attendance').value.rewardXp).to.equal(500);
    const audit = store.database.prepare('SELECT * FROM xp_audit').all();
    expect(audit).to.have.length(1);
    expect(JSON.parse(audit[0].details_json)).to.include({
      section: 'attendance',
      version: 1,
    });
  });

  it('rejects invalid settings without partial updates or audit records', () => {
    for (const patch of [
      { rewardXp: -1 },
      { rewardXp: 0.1 },
      { rewardXp: '500' },
      { rewardXp: Number.MAX_SAFE_INTEGER },
      { unknown: 5 },
      {},
      null,
      [],
    ]) {
      expect(() =>
        store.updateSettings('guild', 'attendance', patch, 0, owner, 1),
      ).to.throw('INVALID_SETTINGS');
    }
    expect(() =>
      store.updateSettings(
        'guild',
        'lifecycle',
        { resetOnLeave: 1 },
        0,
        owner,
        1,
      ),
    ).to.throw('INVALID_SETTINGS');
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_audit').get().n,
    ).to.equal(0);
  });

  it('allows only the owner to delegate and unions allowed role permissions', () => {
    const first = '123456789012345678';
    const second = '234567890123456789';
    const actor = { userId: 'admin', roleIds: [first, second] };
    expect(() =>
      store.updateSettings('guild', 'attendance', { rewardXp: 1 }, 0, actor, 0),
    ).to.throw('FORBIDDEN');
    store.updateSettings(
      'guild',
      'access',
      {
        adminRoles: {
          [first]: ['attendance.manage'],
          [second]: ['lifecycle.manage'],
        },
      },
      0,
      owner,
      1,
    );
    store.updateSettings('guild', 'attendance', { rewardXp: 1 }, 0, actor, 2);
    store.updateSettings(
      'guild',
      'lifecycle',
      { resetOnLeave: false },
      0,
      actor,
      3,
    );
    expect(() =>
      store.updateSettings('guild', 'access', { adminRoles: {} }, 1, actor, 4),
    ).to.throw('FORBIDDEN');
    store.updateSettings('guild', 'access', { adminRoles: {} }, 1, owner, 5);
    expect(() =>
      store.updateSettings('guild', 'attendance', { rewardXp: 2 }, 1, actor, 6),
    ).to.throw('FORBIDDEN');
    expect(() =>
      store.updateSettings(
        'guild',
        'access',
        {
          adminRoles: { [first]: ['access.manage'] },
        },
        2,
        owner,
        7,
      ),
    ).to.throw('INVALID_SETTINGS');
  });

  it('records message, attendance and weighted voice XP without changing activity meaning', () => {
    store.message('guild', 'user', 'message', 0);
    store.attendance('guild', 'user', 0);
    store.voice('guild', 'user', 'channel', 0.5, 0);
    store.checkpoint(300000);
    expect(store.profile('guild', 'user').xp).to.equal(514);
    expect(ledgerTotal(store)).to.equal(514000);
    expect(
      store.database
        .prepare('SELECT kind FROM xp_ledger ORDER BY id')
        .all()
        .map((entry) => entry.kind),
    ).to.deep.equal(['message', 'attendance', 'voice']);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_jobs').get().n,
    ).to.equal(1);
  });

  it('rolls back balances, activity and jobs when ledger persistence fails', () => {
    store.database.exec(`
      CREATE TRIGGER reject_xp_ledger BEFORE INSERT ON xp_ledger
      BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END;
    `);
    expect(() => store.attendance('guild', 'user', 0)).to.throw(
      'ledger unavailable',
    );
    for (const table of [
      'xp_members',
      'xp_attendance',
      'xp_daily',
      'xp_jobs',
    ]) {
      expect(
        store.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
      ).to.equal(0);
    }
  });

  it('uses safe nested transactions and rejects asynchronous transaction results', () => {
    store.transaction(() => {
      store.message('guild', 'user', 'first', 0);
      expect(() =>
        store.transaction(() => {
          store.attendance('guild', 'user', 0);
          throw new Error('inner failure');
        }),
      ).to.throw('inner failure');
      store.message('guild', 'user', 'second', 1000);
    });
    expect(store.profile('guild', 'user').xp).to.equal(8);
    expect(ledgerTotal(store)).to.equal(8000);
    expect(() =>
      store.transaction(() => {
        store.message('guild', 'user', 'third', 2000);
        return Promise.resolve();
      }),
    ).to.throw('synchronous');
    expect(store.profile('guild', 'user').xp).to.equal(8);
    expect(() => store.applyXp('guild', 'user', 1, {})).to.throw('transaction');
  });

  it('resets on leave and rejoin and forfeits refunds belonging to the previous balance', () => {
    store.activate('guild', 'user', 0, 0);
    store.attendance('guild', 'user', 0);
    const version = store.member('guild', 'user').reset_version;
    store.leave('guild', 'user', 1);
    store.activate('guild', 'user', 2, 2);
    const refund = store.refundXp(
      'guild',
      'user',
      500000,
      'refund:old',
      version,
      3,
    );
    expect(refund).to.include({ kind: 'refund_forfeited', delta_milli: 0 });
    expect(store.profile('guild', 'user').xp).to.equal(0);
    expect(ledgerTotal(store)).to.equal(0);
    expect(store.member('guild', 'user').generation).to.equal(2);
    expect(
      store.refundXp('guild', 'user', 500000, 'refund:old', version, 4)
        .duplicate,
    ).to.equal(true);
    expect(() =>
      store.refundXp('guild', 'user', 1, 'refund:old', version, 5),
    ).to.throw('TRANSACTION_CONFLICT');
  });

  it('preserves XP with reset disabled and refunds inactive members without activating them', () => {
    store.updateSettings(
      'guild',
      'lifecycle',
      { resetOnLeave: false },
      0,
      owner,
      0,
    );
    store.attendance('guild', 'user', 0);
    const version = store.member('guild', 'user').reset_version;
    store.leave('guild', 'user', 1);
    store.refundXp('guild', 'user', 1000, 'refund:retained', version, 2);
    expect(store.profile('guild', 'user')).to.include({ xp: 501, rank: null });
    expect(store.member('guild', 'user').active).to.equal(0);
    expect(store.message('guild', 'user', 'late-message', 3)).to.equal(0);
    store.activate('guild', 'user', 4);
    expect(store.profile('guild', 'user').xp).to.equal(501);
    expect(ledgerTotal(store)).to.equal(501000);
    expect(store.stats('guild', 'user', 1, 4).earnedXp).to.equal(500);
  });

  it('applies reset toggled while absent and never restores previously reset XP', () => {
    store.updateSettings(
      'guild',
      'lifecycle',
      { resetOnLeave: false },
      0,
      owner,
      0,
    );
    store.attendance('guild', 'user', 0);
    const version = store.member('guild', 'user').reset_version;
    store.leave('guild', 'user', 1);
    store.updateSettings(
      'guild',
      'lifecycle',
      { resetOnLeave: true },
      1,
      owner,
      2,
    );
    store.activate('guild', 'user', 3);
    store.refundXp('guild', 'user', 1000, 'old', version, 4);
    expect(store.profile('guild', 'user').xp).to.equal(0);
    store.updateSettings(
      'guild',
      'lifecycle',
      { resetOnLeave: false },
      2,
      owner,
      5,
    );
    store.leave('guild', 'user', 6);
    store.activate('guild', 'user', 7);
    expect(store.profile('guild', 'user').xp).to.equal(0);
    expect(ledgerTotal(store)).to.equal(0);
  });

  it('detects an offline rejoin from joined timestamps without resetting the initial baseline', () => {
    store.attendance('guild', 'user', 0);
    store.activate('guild', 'user', 1, 0);
    expect(store.profile('guild', 'user').xp).to.equal(500);
    store.activate('guild', 'user', 2, 0);
    expect(store.profile('guild', 'user').xp).to.equal(500);
    store.activate('guild', 'user', 3, 3);
    expect(store.profile('guild', 'user').xp).to.equal(0);
    expect(ledgerTotal(store)).to.equal(0);
    expect(store.attendance('guild', 'user', 4)).to.equal(false);
  });

  it('does not increment generations on duplicate departure events', () => {
    store.activate('guild', 'user', 0);
    store.leave('guild', 'user', 1);
    const snapshot = store.member('guild', 'user');
    store.leave('guild', 'user', 2);
    expect(store.member('guild', 'user')).to.deep.equal(snapshot);
  });

  it('prevents overflow and rolls back an attendance claim that cannot be credited', () => {
    store.activate('guild', 'user', 0);
    const maximumMilli = Math.floor(Number.MAX_SAFE_INTEGER / 1000) * 1000;
    store.refundXp('guild', 'user', maximumMilli, 'seed', 0, 0);
    expect(() => store.attendance('guild', 'user', 1)).to.throw(
      'INVALID_BALANCE',
    );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_attendance').get().n,
    ).to.equal(0);
    expect(ledgerTotal(store)).to.equal(maximumMilli);
  });

  it('claims jobs per guild and fences acknowledgments from expired workers', () => {
    store.activate('guild', 'user', 0);
    expect(store.claimJob('other', 0)).to.equal(null);
    const first = store.claimJob('guild', 0, 10);
    expect(store.claimJob('guild', 9)).to.equal(null);
    const next = store.claimJob('guild', 10, 10);
    expect(next.attempts).to.equal(2);
    expect(next.claim_token).not.to.equal(first.claim_token);
    expect(() => store.finishJob(first.id, first.claim_token, 11)).to.throw(
      'JOB_CONFLICT',
    );
    expect(store.finishJob(next.id, next.claim_token, 11)).to.equal(
      'completed',
    );
    expect(store.claimJob('guild', 100)).to.equal(null);
  });

  it('limits automatic retries and cancels jobs from a departing membership', () => {
    store.activate('guild', 'user', 0);
    let timestamp = 0;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const job = store.claimJob('guild', timestamp, 100);
      expect(job.attempts).to.equal(attempt);
      expect(
        store.finishJob(
          job.id,
          job.claim_token,
          timestamp + 1,
          'DISCORD_TEMPORARY',
        ),
      ).to.equal(attempt === 3 ? 'review' : 'pending');
      timestamp += 1 + 1000 * 2 ** attempt;
    }
    expect(store.claimJob('guild', timestamp)).to.equal(null);
    store.leave('guild', 'user', timestamp);
    expect(
      store.database.prepare('SELECT state FROM xp_jobs').get().state,
    ).to.equal('cancelled');
  });
});

describe('Attendance counters and ranking interactions', () => {
  let store;
  beforeEach(() => {
    store = new XpStore(':memory:');
  });
  afterEach(() => {
    store.close();
  });

  it('keeps yesterday streaks, expires on a missed day, and starts again at one', () => {
    store.checkIn('guild', 'user', day('2026-11-20'));
    store.checkIn('guild', 'user', day('2026-11-21'));
    expect(
      store.attendanceProfile('guild', 'user', day('2026-11-22')),
    ).to.include({ total: 2, streak: 2, totalRank: 1, streakRank: 1 });
    expect(
      store.attendanceProfile('guild', 'user', day('2026-11-23')),
    ).to.include({ total: 2, streak: 0, totalRank: 1, streakRank: null });
    expect(store.checkIn('guild', 'user', day('2026-11-23'))).to.include({
      awarded: true,
      total: 3,
      streak: 1,
    });

    it('does not count future-dated attendance when reading an earlier calendar day', () => {
      store.checkIn('guild', 'user', day('2026-11-23'));
      store.checkIn('guild', 'user', day('2026-11-25'));
      expect(
        store.attendanceProfile('guild', 'user', day('2026-11-24')),
      ).to.include({ total: 1, streak: 1 });
      expect(
        store.attendanceProfile('guild', 'user', day('2026-11-22')),
      ).to.include({ total: 0, streak: 0, totalRank: null, streakRank: null });
    });
    expect(store.checkIn('guild', 'user', day('2026-11-23'))).to.include({
      awarded: false,
      rewardXp: 0,
      total: 3,
      streak: 1,
    });
  });

  it('handles the Korean midnight boundary with a single calendar-day award', () => {
    const before = Date.parse('2026-11-24T14:59:59.999Z');
    const after = before + 1;
    expect(store.checkIn('guild', 'user', before).total).to.equal(1);
    expect(store.checkIn('guild', 'user', after)).to.include({
      total: 2,
      streak: 2,
    });
    expect(store.checkIn('guild', 'user', after + 1).awarded).to.equal(false);
  });

  it('renders actual Korean-month attendance and historical best without future days', () => {
    for (const date of [
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-10',
      '2026-12-11',
    ])
      store.checkIn('guild', 'user', day(date));
    const now = day('2026-12-10');
    expect(store.attendanceCalendar('guild', 'user', now)).to.deep.equal({
      today: '2026-12-10',
      days: ['2026-12-01', '2026-12-10'],
      best: 3,
    });
    const reply = xpReply(
      store,
      { guildId: 'guild', user: { id: 'user' }, commandName: '출석' },
      now,
    );
    const png = PNG.sync.read(reply.files[0].attachment);
    const colorAt = (x, y) => [
      ...png.data.subarray(
        (y * png.width + x) * 4,
        (y * png.width + x) * 4 + 3,
      ),
    ];
    const pastCheckIn = colorAt(254, 454);
    const todayCheckIn = colorAt(450, 512);
    const upcoming = colorAt(548, 512);
    expect(pastCheckIn).not.to.deep.equal(upcoming);
    expect(todayCheckIn).not.to.deep.equal(pastCheckIn);
    expect(todayCheckIn).not.to.deep.equal(upcoming);
    expect(reply.files[0]).not.to.have.property('description');
    expect(reply.embeds[0].image.url).to.equal('attachment://attendance.png');
    expect(reply.components[0].components).to.have.length(3);
    expect(reply.content).to.equal(XP_KO.attendanceAlready);
    expect(ledgerTotal(store)).to.equal(2500000);
  });

  it('keeps the last check-in visible when the calendar spans six weeks', () => {
    const reply = xpReply(
      store,
      { guildId: 'guild', user: { id: 'user' }, commandName: '출석' },
      day('2026-08-31'),
    );
    const png = PNG.sync.read(reply.files[0].attachment);
    // August 31 is Monday in the sixth calendar row.
    const row = 744 * png.width;
    const inside = (row + 156) * 4;
    const outside = (row + 140) * 4;
    expect(png.data[inside + 3]).to.equal(255);
    expect(png.data.subarray(inside, inside + 3)).not.to.deep.equal(
      png.data.subarray(outside, outside + 3),
    );
  });

  it('themes the card by Seoul sunrise and sunset with two-hour twilight windows', () => {
    const kst = (value) => Date.parse(`${value}+09:00`);
    // Seoul on 2026-12-10: sunrise about 07:36, sunset about 17:14.
    expect(attendancePhase(kst('2026-12-10T06:30'))).to.equal('night');
    expect(attendancePhase(kst('2026-12-10T06:45'))).to.equal('twilight');
    expect(attendancePhase(kst('2026-12-10T08:30'))).to.equal('twilight');
    expect(attendancePhase(kst('2026-12-10T08:45'))).to.equal('day');
    expect(attendancePhase(kst('2026-12-10T16:05'))).to.equal('day');
    expect(attendancePhase(kst('2026-12-10T16:20'))).to.equal('twilight');
    expect(attendancePhase(kst('2026-12-10T18:10'))).to.equal('twilight');
    expect(attendancePhase(kst('2026-12-10T18:20'))).to.equal('night');
    // Summer days are longer: 06:30 is already daytime in June.
    expect(attendancePhase(kst('2026-06-21T06:30'))).to.equal('day');
    const corner = (timestamp) => {
      const reply = xpReply(
        store,
        { guildId: 'guild', user: { id: 'user' }, commandName: '출석' },
        timestamp,
      );
      return [...PNG.sync.read(reply.files[0].attachment).data.subarray(0, 3)];
    };
    const day = corner(kst('2026-12-10T12:00'));
    const night = corner(kst('2026-12-10T23:00'));
    expect(day[2]).to.be.above(200);
    expect(night[2]).to.be.below(100);
  });

  it('uses the Korean month for the calendar at midnight', () => {
    const before = Date.parse('2026-11-30T14:59:59.999Z');
    store.checkIn('guild', 'user', before);
    store.checkIn('guild', 'user', before + 1);
    expect(store.attendanceCalendar('guild', 'user', before + 1)).to.deep.equal(
      {
        today: '2026-12-01',
        days: ['2026-12-01'],
        best: 2,
      },
    );
  });

  it('uses configured rewards only for future claims including a zero reward', () => {
    expect(store.checkIn('guild', 'user', 0).rewardXp).to.equal(500);
    store.updateSettings('guild', 'attendance', { rewardXp: 750 }, 0, owner, 1);
    expect(store.checkIn('guild', 'user', 2).rewardXp).to.equal(0);
    expect(store.checkIn('guild', 'user', 86400000).rewardXp).to.equal(750);
    store.updateSettings(
      'guild',
      'attendance',
      { rewardXp: 0 },
      1,
      owner,
      86400001,
    );
    expect(store.checkIn('guild', 'user', 2 * 86400000)).to.include({
      awarded: true,
      rewardXp: 0,
      total: 3,
      streak: 3,
    });
    expect(store.profile('guild', 'user').xp).to.equal(1250);
    expect(ledgerTotal(store)).to.equal(1250000);
  });

  it('shows at most ten, shares tied ranks and separately reports a member outside the list', () => {
    const today = day('2026-11-24');
    for (let index = 0; index < 12; index += 1) {
      const id = `member-${String(index).padStart(2, '0')}`;
      store.checkIn('guild', id, today);
      if (index < 10) store.checkIn('guild', id, today - 86400000);
    }
    const ranking = store.attendanceLeaderboard('guild', 'total', today);
    expect(ranking).to.have.length(10);
    expect(ranking.every((member) => member.totalRank === 1)).to.equal(true);
    expect(
      store.attendanceProfile('guild', 'member-11', today).totalRank,
    ).to.equal(11);
    const reply = xpRankingReply(store, 'guild', 'member-11', 'total', today);
    expect(
      reply.embeds[0].description.split('\n\n')[0].split('\n'),
    ).to.have.length(10);
    expect(reply.embeds[0].description).to.include('**내 순위:** 11위');
    expect(
      reply.components[0].components.map((button) => button.label),
    ).to.deep.equal(['경험치 순위', '누적 출석 순위', '연속 출석 순위']);
    expect(reply.allowedMentions.parse).to.deep.equal([]);
  });

  it('excludes departed members and zero streaks while preserving attendance history', () => {
    const today = day('2026-11-24');
    store.checkIn('guild', 'user', today);
    store.checkIn('other', 'other', today);
    store.leave('guild', 'user', today + 1);
    expect(store.attendanceLeaderboard('guild', 'total', today)).to.deep.equal(
      [],
    );
    store.activate('guild', 'user', today + 2);
    expect(store.checkIn('guild', 'user', today + 3)).to.include({
      awarded: false,
      total: 1,
    });
    expect(
      store.attendanceLeaderboard('guild', 'streak', today + 2 * 86400000),
    ).to.deep.equal([]);
    expect(() =>
      store.attendanceLeaderboard('guild', 'arbitrary', today),
    ).to.throw('INVALID_RANKING');
  });

  it('keeps totals and streaks on duplicate command responses using the actual reward', () => {
    store.updateSettings('guild', 'attendance', { rewardXp: 750 }, 0, owner, 0);
    const interaction = {
      guildId: 'guild',
      user: { id: 'user' },
      commandName: '출석',
    };
    const first = xpReply(store, interaction, 0);
    expect(first.content).to.include('750 xp');
    expect(first.embeds[0].description).to.equal(
      '**누적 출석:** 1일 · 1위 · **연속 출석:** 1일 · 1위',
    );
    const duplicate = xpReply(store, interaction, 0);
    expect(duplicate.content).to.equal(XP_KO.attendanceAlready);
    expect(duplicate.embeds).to.deep.equal(first.embeds);
    expect(ledgerTotal(store)).to.equal(750000);
  });

  it('routes ranking buttons without granting attendance or overwriting another message', async () => {
    const replies = [];
    let checkpoints = 0;
    const tracker = {
      guildId: 'guild',
      active: true,
      checkpoint: () => {
        checkpoints += 1;
      },
    };
    const interaction = {
      guildId: 'guild',
      user: { id: 'user' },
      customId: 'xp:ranking:total',
      isChatInputCommand: () => false,
      isButton: () => true,
      async deferReply() {
        this.deferred = true;
      },
      async editReply(response) {
        replies.push(response);
      },
    };
    await handleXpInteraction(interaction, store, tracker);
    expect(interaction.deferred).to.equal(true);
    expect(replies[0].embeds[0].description).to.equal(
      `${XP_KO.emptyLeaderboard}\n\n**내 순위:** 순위 없음`,
    );
    expect(checkpoints).to.equal(0);
    expect(ledgerTotal(store)).to.equal(0);
    await handleXpInteraction(
      { ...interaction, customId: 'another-feature' },
      store,
      tracker,
    );
    expect(replies).to.have.length(1);
  });

  it('rejects ranking access in another guild or during tracker unavailability', async () => {
    for (const active of [false, true]) {
      let response;
      const interaction = {
        guildId: active ? 'other' : 'guild',
        user: { id: 'user' },
        customId: 'xp:ranking:streak',
        isChatInputCommand: () => false,
        isButton: () => true,
        async deferReply() {},
        async editReply(value) {
          response = value;
        },
      };
      await handleXpInteraction(interaction, store, {
        guildId: 'guild',
        active,
      });
      expect(response).to.equal(XP_KO.trackingUnavailable);
    }
  });

  it('reconciles real member join timestamps and ignores bot members on startup', () => {
    const guild = { id: 'guild', voiceStates: { cache: new Map() } };
    const tracker = new XpTracker(store, guild.id);
    const member = (joinedTimestamp) => ({
      id: 'user',
      user: { bot: false },
      joinedTimestamp,
    });
    tracker.start(guild, [member(0), { id: 'bot', user: { bot: true } }], 0);
    store.attendance('guild', 'user', 0);
    tracker.suspend();
    tracker.start(guild, [member(100)], 101);
    expect(store.profile('guild', 'user').xp).to.equal(0);
    expect(store.member('guild', 'user').generation).to.equal(2);
    expect(store.member('guild', 'bot')).to.equal(undefined);
  });
});

describe('XP schema upgrades and persistence', () => {
  it('upgrades v6 products into the first category once and rolls back a late settings migration failure', () => {
    const store = new XpStore(':memory:');
    try {
      store.activate('guild', 'user', 0, 1);
      store.message('guild', 'user', 'before-category', 1);
      const profile = store.profile('guild', 'user');
      store.database.exec(`
        DROP INDEX xp_products_category;
        ALTER TABLE xp_products DROP COLUMN category_id;
        DROP TABLE xp_pvp_matches;
        DROP TABLE xp_log_deliveries;
        PRAGMA user_version = 6;
        INSERT INTO xp_products (guild_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at)
          VALUES ('guild', 3, '상품', '설명', 'role', 100, 0, 7, 1),
                 ('other', 2, '다른 상품', '', 'role', 50, 1, 0, 1);
        INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by)
          VALUES ('guild', 'shop', 3, '{"enabled":false}', 5, 'owner');
        CREATE TRIGGER reject_category_migration BEFORE UPDATE ON xp_settings
          BEGIN SELECT RAISE(ABORT, 'migration failure'); END;
      `);
      const products = store.database
        .prepare('SELECT * FROM xp_products ORDER BY id')
        .all();
      expect(() => migrateXpDatabase(store.database)).to.throw(
        'migration failure',
      );
      expect(
        store.database.prepare('PRAGMA user_version').get().user_version,
      ).to.equal(6);
      expect(
        store.database.prepare('SELECT * FROM xp_products ORDER BY id').all(),
      ).to.deep.equal(products);
      store.database.exec('DROP TRIGGER reject_category_migration');
      migrateXpDatabase(store.database);
      const settings = store.settings('guild', 'shop');
      expect(settings.version).to.equal(4);
      expect(settings.value.enabled).to.equal(false);
      expect(settings.value.categories[0].id).to.equal('default');
      expect(settings.value.categories[0].name).to.equal('열람권');
      expect(settings.value.intro).to.be.a('string');
      const saved = store.database
        .prepare('SELECT * FROM xp_products ORDER BY id')
        .all();
      expect(
        saved.map(({ category_id, ...item }) => {
          expect(category_id).to.equal(settings.value.categories[0].id);
          return item;
        }),
      ).to.deep.equal(
        products.map((item, index) =>
          index === 0
            ? {
                ...item,
                sort_order: 0,
                version: item.version + 1,
                updated_at: saved[index].updated_at,
              }
            : item,
        ),
      );
      migrateXpDatabase(store.database);
      expect(store.settings('guild', 'shop')).to.deep.equal(settings);
      expect(store.profile('guild', 'user')).to.deep.equal(profile);
      expect(
        store.database.prepare('PRAGMA integrity_check').get().integrity_check,
      ).to.equal('ok');
    } finally {
      store.close();
    }
  });

  it('normalizes legacy order per guild/category once, preserves product and economy data, and rolls back late failures', () => {
    const store = new XpStore(':memory:');
    try {
      store.message('guild', 'user', 'before-category-order', 1);
      store.checkIn('guild', 'user', 1);
      const insert = store.database.prepare(
        'INSERT INTO xp_products (guild_id, category_id, version, title, description, role_id, price_xp, enabled, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, 100, 0, ?, 1)',
      );
      const seeds = [
        ['guild', 'default', 3, 10],
        ['guild', 'default', 2, -2],
        ['guild', 'default', 5, 10],
        ['guild', 'special', 4, 0],
        ['guild', 'special', 6, 99],
        ['other', 'default', 2, 0],
        ['other', 'default', 3, 5],
      ];
      seeds.forEach(([guildId, categoryId, version, sortOrder], index) => {
        insert.run(
          guildId,
          categoryId,
          version,
          `상품 ${index}`,
          `설명 ${index}`,
          `role-${index}`,
          sortOrder,
        );
      });
      const rows = () =>
        store.database.prepare('SELECT * FROM xp_products ORDER BY id').all();
      const before = rows();
      const tables = store.database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('xp_products', 'xp_log_deliveries', 'xp_pvp_matches') ORDER BY name",
        )
        .all();
      const others = () =>
        tables.map(({ name }) =>
          store.database
            .prepare(`SELECT * FROM "${name}" ORDER BY rowid`)
            .all(),
        );
      const beforeOthers = others();
      store.database.exec(`
        DROP TABLE xp_pvp_matches;
        DROP TABLE xp_log_deliveries;
        PRAGMA user_version = 7;
        CREATE TRIGGER reject_category_order BEFORE UPDATE OF sort_order ON xp_products
          WHEN NEW.id = 7 BEGIN SELECT RAISE(ABORT, 'order migration failure'); END;
      `);
      expect(() => migrateXpDatabase(store.database)).to.throw(
        'order migration failure',
      );
      expect(
        store.database.prepare('PRAGMA user_version').get().user_version,
      ).to.equal(7);
      expect(rows()).to.deep.equal(before);
      expect(others()).to.deep.equal(beforeOthers);
      store.database.exec('DROP TRIGGER reject_category_order');
      migrateXpDatabase(store.database);
      const after = rows();
      expect(after.map((row) => row.sort_order)).to.deep.equal([
        1, 0, 2, 0, 1, 0, 1,
      ]);
      expect(after.map((row) => row.version)).to.deep.equal([
        4, 3, 6, 4, 7, 2, 4,
      ]);
      const productFields = (row) =>
        Object.fromEntries(
          Object.entries(row).filter(
            ([key]) => !['sort_order', 'version', 'updated_at'].includes(key),
          ),
        );
      expect(after.map(productFields)).to.deep.equal(before.map(productFields));
      expect(
        after
          .filter((row) => [4, 6].includes(row.id))
          .map((row) => row.updated_at),
      ).to.deep.equal([1, 1]);
      expect(others()).to.deep.equal(beforeOthers);
      expect(
        store.database.prepare('PRAGMA user_version').get().user_version,
      ).to.equal(17);
      migrateXpDatabase(store.database);
      expect(rows()).to.deep.equal(after);
      expect(others()).to.deep.equal(beforeOthers);
      expect(
        store.database.prepare('PRAGMA integrity_check').get().integrity_check,
      ).to.equal('ok');
    } finally {
      store.close();
    }
  });

  it('rolls back a migration with unsafe or fractional legacy balances', () => {
    for (const balance of ['9007199254740992', '1.5']) {
      const database = new DatabaseSync(':memory:');
      try {
        database.exec(`
          CREATE TABLE xp_members (guild_id TEXT, user_id TEXT, xp_milli INTEGER);
          INSERT INTO xp_members VALUES ('guild', 'user', ${balance});
        `);
        expect(() => migrateXpDatabase(database)).to.throw('safe range');
        expect(
          database.prepare('PRAGMA user_version').get().user_version,
        ).to.equal(0);
        expect(
          database
            .prepare('PRAGMA table_info(xp_members)')
            .all()
            .map((column) => column.name),
        ).to.deep.equal(['guild_id', 'user_id', 'xp_milli']);
        expect(
          database
            .prepare(
              "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'xp_ledger'",
            )
            .get().n,
        ).to.equal(0);
      } finally {
        database.close();
      }
    }
  });
  it('upgrades a legacy database once without changing balances or attendance history', () => {
    const directory = mkdtempSync(join(tmpdir(), 'off-record-migration-'));
    const filename = join(directory, 'xp.sqlite');
    try {
      const legacy = new DatabaseSync(filename);
      legacy.exec(`
        CREATE TABLE xp_members (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
          xp_milli INTEGER NOT NULL DEFAULT 0 CHECK (xp_milli >= 0),
          messages INTEGER NOT NULL DEFAULT 0, voice_ms INTEGER NOT NULL DEFAULT 0,
          last_message_at INTEGER, active INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (guild_id, user_id)
        );
        INSERT INTO xp_members (guild_id, user_id, xp_milli, messages)
          VALUES ('guild', 'user', 588125, 9);
        CREATE TABLE xp_attendance (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL,
          PRIMARY KEY (guild_id, user_id, day)
        );
        INSERT INTO xp_attendance VALUES
          ('guild', 'user', '2026-11-23'), ('guild', 'user', '2026-11-24');
      `);
      legacy.close();
      for (let index = 0; index < 2; index += 1) {
        const store = new XpStore(filename);
        try {
          expect(store.profile('guild', 'user')).to.include({
            xp: 588,
            level: 4,
            messages: 9,
          });
          expect(ledgerTotal(store)).to.equal(588000);
          expect(
            store.attendanceProfile('guild', 'user', day('2026-11-24')),
          ).to.include({ total: 2, streak: 2 });
          expect(
            store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get()
              .n,
          ).to.equal(2);
          expect(
            store.database.prepare('PRAGMA integrity_check').get()
              .integrity_check,
          ).to.equal('ok');
        } finally {
          store.close();
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves settings, ledger and queued work across independent connections', () => {
    const directory = mkdtempSync(join(tmpdir(), 'off-record-persistence-'));
    const filename = join(directory, 'xp.sqlite');
    try {
      let store = new XpStore(filename);
      store.updateSettings(
        'guild',
        'attendance',
        { rewardXp: 700 },
        0,
        owner,
        0,
      );
      store.attendance('guild', 'user', 0);
      store.close();
      store = new XpStore(filename);
      const second = new XpStore(filename);
      try {
        expect(store.settings('guild', 'attendance').value.rewardXp).to.equal(
          700,
        );
        expect(ledgerTotal(store)).to.equal(700000);
        store.updateSettings(
          'guild',
          'attendance',
          { rewardXp: 800 },
          1,
          owner,
          1,
        );
        expect(() =>
          second.updateSettings(
            'guild',
            'attendance',
            { rewardXp: 900 },
            1,
            owner,
            2,
          ),
        ).to.throw('SETTINGS_CONFLICT');
        const job = store.claimJob('guild', LEVEL_JOB_DELAY_MS + 1);
        expect(job).not.to.equal(null);
        expect(second.claimJob('guild', 1)).to.equal(null);
        expect(second.attendance('guild', 'user', 1)).to.equal(false);
      } finally {
        second.close();
        store.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a newer schema without creating application tables', () => {
    const directory = mkdtempSync(join(tmpdir(), 'off-record-future-'));
    const filename = join(directory, 'xp.sqlite');
    try {
      let database = new DatabaseSync(filename);
      database.exec('PRAGMA user_version = 99');
      database.close();
      expect(() => new XpStore(filename)).to.throw('newer');
      database = new DatabaseSync(filename);
      try {
        expect(
          database
            .prepare(
              "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'",
            )
            .get().n,
        ).to.equal(0);
      } finally {
        database.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
