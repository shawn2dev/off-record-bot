import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import { withReplayFixture } from './santa-replay-fixture.js';
import { XpEconomy } from '../src/xp-economy.js';
import {
  XP_OWNER_ID,
  validateXpSettings,
  defaultXpSettings,
} from '../src/xp-settings.js';
import { XpError } from '../src/xp-errors.js';
import { xpForLevel } from '../src/xp.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import {
  XpSantaGame,
  SANTA_REWARD_ROLE_ID,
  pendingSantaRewardRoleIds,
} from '../src/xp-santa.js';
import { enqueueLevelRoles } from '../src/xp-level-roles.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const roleId = '333333333333333333';
const otherRole = '444444444444444444';
const rule = (fromLevel = 0, removeLevel = 3, role = roleId) => ({
  roleId: role,
  fromLevel,
  removeLevel,
});

describe('Durable level-range roles', () => {
  let store, economy, members, roles, calls, now, directory;
  beforeEach(() => {
    directory = null;
    now = 100000;
    store = new XpStore(':memory:');
    store.levelJobDelayMs = 0;
    members = new Map(
      [XP_OWNER_ID, userId].map((id) => [
        id,
        {
          userId: id,
          bot: false,
          joinedAt: 1,
          roleIds: [],
          nickname: null,
          displayName: 'member',
          manageable: true,
        },
      ]),
    );
    for (const id of members.keys()) store.activate(guildId, id, now, 1);
    roles = [roleId, otherRole].map((id) => ({
      id,
      name: id,
      managed: false,
      dangerous: false,
      manageable: true,
    }));
    calls = [];
    const change = async (id, role, expected, add) => {
      expected.guard();
      calls.push([add ? 'add' : 'remove', id, role]);
      members.get(id).roleIds = [
        ...new Set(
          members
            .get(id)
            .roleIds.filter((value) => value !== role)
            .concat(add ? [role] : []),
        ),
      ];
    };
    economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      rng: () => 0,
      discord: {
        member: async (id) => structuredClone(members.get(id) ?? null),
        roles: async () => structuredClone(roles),
        addRole: (id, role, expected) => change(id, role, expected, true),
        removeRole: (id, role, expected) => change(id, role, expected, false),
      },
    });
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const configure = (rules, enabled = true) =>
    economy.execute('settings.update', XP_OWNER_ID, {
      section: 'levelroles',
      version: store.settings(guildId, 'levelroles').version,
      patch: { enabled, rules },
    });
  const level = (value) =>
    economy.execute('xp.adjust', XP_OWNER_ID, {
      userId,
      amount: xpForLevel(value),
      operation: 'set',
      reason: 'test',
      key: `level:${value}:${now++}`,
    });
  const drain = async () => {
    for (let i = 0; i < 15; i += 1) await economy.tick();
  };
  const has = (role = roleId) => members.get(userId).roleIds.includes(role);

  it('delivers the first Santa reward once, retries pending roles after restart, and respects later manual removal', async () => {
    store.database
      .prepare(
        'INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)',
      )
      .run(guildId, userId);
    roles.push({ ...roles[0], id: SANTA_REWARD_ROLE_ID });
    const game = withReplayFixture(
      new XpSantaGame({
        store,
        clock: () => now,
        logs: economy.logs,
      }),
    );
    game.start(guildId, userId, 'first');
    now += 180000;
    assert.equal(
      game.finish(guildId, userId, 'first', 180000).reward.state,
      'awarded',
    );
    const discord = economy.discord;
    const add = discord.addRole;
    discord.addRole = async () => {
      throw new Error('Temporary role delivery failure');
    };
    await economy.tick();
    assert.deepEqual(pendingSantaRewardRoleIds(store, guildId, userId), [
      SANTA_REWARD_ROLE_ID,
    ]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      now += 60000;
      await economy.tick();
    }
    assert.equal(
      store.database
        .prepare("SELECT state FROM xp_jobs WHERE kind='levelrole'")
        .get().state,
      'review',
    );
    assert.equal(
      game.finish(guildId, userId, 'first', 180000).reward.state,
      'awarded',
    );
    assert.equal(
      store.database
        .prepare("SELECT state FROM xp_jobs WHERE kind='levelrole'")
        .get().state,
      'pending',
    );
    await economy.close();
    discord.addRole = add;
    economy = new XpEconomy(store, { guildId, clock: () => now, discord });
    now += 60000;
    await drain();
    assert.equal(has(SANTA_REWARD_ROLE_ID), true);
    assert.deepEqual(pendingSantaRewardRoleIds(store, guildId, userId), []);
    members.get(userId).roleIds = [];
    enqueueLevelRoles(store, guildId, userId, now, [SANTA_REWARD_ROLE_ID]);
    await drain();
    assert.equal(has(SANTA_REWARD_ROLE_ID), false);
    game.start(guildId, userId, 'second');
    now += 180000;
    assert.equal(
      game.finish(guildId, userId, 'second', 180000).reward.state,
      'already',
    );
    assert.equal(store.member(guildId, userId).xp_milli, 1225000);
    store.leave(guildId, userId, now);
    members.get(userId).joinedAt = 2;
    store.activate(guildId, userId, ++now, 2);
    enqueueLevelRoles(store, guildId, userId, now, [SANTA_REWARD_ROLE_ID]);
    await drain();
    assert.equal(has(SANTA_REWARD_ROLE_ID), false);
    assert.equal(
      calls.filter(
        ([action, , id]) => action === 'add' && id === SANTA_REWARD_ROLE_ID,
      ).length,
      1,
    );
  });

  it('acknowledges an already present Santa reward role without regranting it after removal', async () => {
    store.database
      .prepare(
        'INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)',
      )
      .run(guildId, userId);
    roles.push({ ...roles[0], id: SANTA_REWARD_ROLE_ID });
    members.get(userId).roleIds.push(SANTA_REWARD_ROLE_ID);
    const game = withReplayFixture(
      new XpSantaGame({
        store,
        clock: () => now,
        logs: economy.logs,
      }),
    );
    game.start(guildId, userId, 'existing');
    now += 180000;
    game.finish(guildId, userId, 'existing', 180000);
    await drain();
    assert.deepEqual(pendingSantaRewardRoleIds(store, guildId, userId), []);
    members.get(userId).roleIds = [];
    enqueueLevelRoles(store, guildId, userId, now, [SANTA_REWARD_ROLE_ID]);
    await drain();
    assert.equal(has(SANTA_REWARD_ROLE_ID), false);
    assert.equal(calls.length, 0);
  });

  it('reserves the Santa role against level automation that could regrant or remove a one-time reward', async () => {
    roles.push({ ...roles[0], id: SANTA_REWARD_ROLE_ID });
    await assert.rejects(configure([rule(0, null, SANTA_REWARD_ROLE_ID)]), {
      code: 'SANTA_ROLE_CONFLICT',
    });
  });

  it('is disabled by default and enforces exact rule shape, unique roles and exclusive removal levels', () => {
    assert.deepEqual(defaultXpSettings('levelroles'), {
      enabled: false,
      rules: [],
    });
    for (const rules of [
      [rule(-1)],
      [rule(3, 3)],
      [rule(3, 2)],
      [rule(0, 1.5)],
      [rule(0, null), rule(1)],
      [{ ...rule(), roleId: 'bad' }],
      [{ ...rule(), extra: true }],
      [{ ...rule(), fromLevel: '0' }],
    ]) {
      assert.throws(
        () =>
          validateXpSettings(
            'levelroles',
            { enabled: true, rules },
            defaultXpSettings('levelroles'),
          ),
        /INVALID_SETTINGS/,
      );
    }
    assert.equal(
      validateXpSettings(
        'levelroles',
        { rules: [rule(3, null)] },
        defaultXpSettings('levelroles'),
      ).rules[0].removeLevel,
      null,
    );
  });

  it('applies saved rules to existing members at both boundaries, on increases and decreases, without duplicate grants', async () => {
    await configure([rule(1, 3)]);
    await drain();
    assert.equal(has(), false);
    await level(1);
    await drain();
    assert.equal(has(), true);
    await level(2);
    await drain();
    assert.equal(has(), true);
    await level(3);
    await drain();
    assert.equal(has(), false);
    await level(2);
    await drain();
    assert.equal(has(), true);
    await level(0);
    await drain();
    assert.equal(has(), false);
    assert.equal(
      calls.filter(([op, id]) => op === 'add' && id === userId).length,
      2,
    );
  });

  it('supports independent overlapping roles and an empty removal level with no upper bound', async () => {
    await configure([rule(0, null), rule(2, 4, otherRole)]);
    await level(2);
    await drain();
    assert.equal(has(), true);
    assert.equal(has(otherRole), true);
    await level(100);
    await drain();
    assert.equal(has(), true);
    assert.equal(has(otherRole), false);
  });

  it('removes manually assigned roles outside their range and after rule deletion or disabling', async () => {
    members.get(userId).roleIds = [roleId];
    await configure([rule(5, 10)]);
    await drain();
    assert.equal(has(), false);
    await level(5);
    await drain();
    assert.equal(has(), true);
    await configure([]);
    await drain();
    assert.equal(has(), false);
    await configure([rule(0, null)]);
    await drain();
    assert.equal(has(), true);
    await configure([rule(0, null)], false);
    await drain();
    assert.equal(has(), false);
    const previous = calls.length;
    await level(6);
    await drain();
    assert.equal(calls.length, previous);
  });

  it('does not lose cleanup when settings are edited repeatedly before the sweep runs', async () => {
    await configure([rule(0, null)]);
    await drain();
    assert.equal(has(), true);
    await configure([rule(0, null, otherRole)]);
    await configure([]);
    await drain();
    assert.equal(has(), false);
    assert.equal(has(otherRole), false);
  });

  it('recomputes roles for formula edits and balance reset, preserving new reset job generations', async () => {
    await configure([rule(0, 3)]);
    await level(3);
    await drain();
    assert.equal(has(), false);
    const activity = store.settings(guildId, 'activity');
    await economy.execute('settings.update', XP_OWNER_ID, {
      section: 'activity',
      version: activity.version,
      patch: {
        levelFormula: { quadratic: 1000, linear: 0, constant: -2, divisor: 3 },
      },
    });
    await drain();
    assert.equal(has(), true);
    store.transaction(() => store.resetBalance(guildId, userId, now++, 'test'));
    await drain();
    assert.equal(has(), true);
    assert.equal(store.profile(guildId, userId).level, 0);
  });

  it('queues newly joined members and never mutates departed members', async () => {
    await configure([rule(0, null)]);
    await drain();
    const newcomer = '555555555555555555';
    members.set(newcomer, {
      ...structuredClone(members.get(userId)),
      userId: newcomer,
      roleIds: [],
    });
    store.activate(guildId, newcomer, now++, 1);
    await drain();
    assert.ok(members.get(newcomer).roleIds.includes(roleId));
    await configure([]);
    store.leave(guildId, userId, now++);
    const previous = calls.filter(([, id]) => id === userId).length;
    await drain();
    assert.equal(calls.filter(([, id]) => id === userId).length, previous);
  });

  it('uses a distinct owner-grantable permission and keeps nickname logs separate', async () => {
    await assert.rejects(
      economy.execute('settings.update', userId, {
        section: 'levelroles',
        version: 0,
        patch: { enabled: true },
      }),
      /FORBIDDEN/,
    );
    await configure([rule()]);
    await drain();
    const status = await economy.execute('levelroles.status', XP_OWNER_ID);
    assert.ok(status.items.length > 0);
    const nickname = await economy.execute('nickname.status', XP_OWNER_ID);
    assert.equal(
      nickname.items.some((job) =>
        status.items.some((other) => other.id === job.id),
      ),
      false,
    );
    await assert.rejects(
      economy.execute('levelroles.status', userId),
      /FORBIDDEN/,
    );
  });

  it('rejects unsafe and shop/admin role conflicts in both directions', async () => {
    roles[0].dangerous = true;
    await assert.rejects(configure([rule()]), /UNSAFE_ROLE/);
    roles[0].dangerous = false;
    await configure([rule()]);
    await assert.rejects(
      economy.execute('settings.update', XP_OWNER_ID, {
        section: 'access',
        version: 0,
        patch: { adminRoles: { [roleId]: ['admin.view'] } },
      }),
      /LEVEL_ROLE_CONFLICT/,
    );
    await assert.rejects(
      economy.execute('products.save', XP_OWNER_ID, {
        key: 'conflict',
        version: 0,
        product: {
          title: 'test',
          description: '',
          roleId,
          priceXp: 1,
          enabled: true,
          categoryId: 'default',
          sortOrder: 0,
        },
      }),
      /LEVEL_ROLE_CONFLICT/,
    );
  });

  it('persists failed role work for bounded retries and exposes review jobs for explicit retry', async () => {
    economy.discord.addRole = async () => {
      throw new XpError('UNAVAILABLE');
    };
    await configure([rule(0, null)]);
    for (let i = 0; i < 8; i += 1) {
      await economy.tick();
      now += 10000;
    }
    const status = await economy.execute('levelroles.status', XP_OWNER_ID);
    assert.equal(status.counts.review, 2);
    await economy.execute('levelroles.sync', XP_OWNER_ID);
    await economy.tick();
    assert.ok(
      store.database
        .prepare(
          "SELECT 1 FROM xp_jobs WHERE kind='levelrole' AND state='pending'",
        )
        .get(),
    );
  });

  it('retains role cleanup conflicts before a saved sweep has enqueued its first member', async () => {
    await configure([rule(0, null)]);
    await drain();
    await configure([]);
    await assert.rejects(
      economy.execute('settings.update', XP_OWNER_ID, {
        section: 'access',
        version: 0,
        patch: { adminRoles: { [roleId]: ['admin.view'] } },
      }),
      /LEVEL_ROLE_CONFLICT/,
    );
    await drain();
    await economy.execute('settings.update', XP_OWNER_ID, {
      section: 'access',
      version: 0,
      patch: { adminRoles: { [roleId]: ['admin.view'] } },
    });
    assert.equal(has(), false);
  });

  it('preserves queued role work during a bot pause and keeps nickname-only pauses independent', async () => {
    await configure([rule(0, null)]);
    economy.isAvailable = () => false;
    await drain();
    assert.equal(calls.length, 0);
    economy.nicknamePaused = true;
    economy.isAvailable = () => true;
    await drain();
    assert.equal(has(), true);
  });

  it('waits for game presentation to finish and cancels stale setting grants before dispatch', async () => {
    await configure([rule(0, null)]);
    economy.activeGames.set(userId, {});
    await drain();
    assert.equal(has(), false);
    economy.activeGames.delete(userId);
    const original = economy.discord.addRole;
    let changed = false;
    economy.discord.addRole = async (id, role, expected) => {
      if (!changed) {
        changed = true;
        await configure([], false);
      }
      return original(id, role, expected);
    };
    await drain();
    assert.equal(has(), false);
  });

  it('resumes saved cleanup after closing and reopening the database', async () => {
    await configure([rule(0, null)]);
    await drain();
    assert.equal(has(), true);
    await configure([]);
    directory = mkdtempSync(join(tmpdir(), 'offrecord-level-role-'));
    const path = join(directory, 'xp.sqlite');
    store.database.prepare('VACUUM INTO ?').run(path);
    const discord = economy.discord;
    await economy.close();
    store.close();
    store = new XpStore(path);
    store.levelJobDelayMs = 0;
    economy = new XpEconomy(store, { guildId, discord, clock: () => now });
    await drain();
    assert.equal(has(), false);
    assert.equal(
      (await economy.execute('levelroles.status', XP_OWNER_ID)).counts.review ??
        0,
      0,
    );
  });

  it('defers a game that starts during role reads without consuming retries or recording a sync failure', async () => {
    await configure([rule(0, null)]);
    const original = economy.discord.roles;
    economy.discord.roles = async () => {
      economy.activeGames.set(userId, {});
      return original();
    };
    await economy.tick();
    economy.activeGames.delete(userId);
    economy.discord.roles = original;
    const job = store.database
      .prepare("SELECT * FROM xp_jobs WHERE kind='levelrole' AND user_id=?")
      .get(userId);
    assert.equal(job.state, 'pending');
    assert.equal(job.attempts, 0);
    assert.equal(job.error_code, null);
    assert.equal(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE action='diagnostic.levelrole'",
        )
        .get().n,
      0,
    );
    await drain();
    assert.equal(has(), true);
  });

  it('migrates schema11 jobs without changing any existing job or financial row', () => {
    store.checkIn(guildId, userId, now);
    const db = store.database;
    const before = db.prepare('SELECT * FROM xp_jobs ORDER BY id').all();
    const ledger = db.prepare('SELECT * FROM xp_ledger').all();
    const profile = store.profile(guildId, userId);
    assert.ok(ledger.length > 0);
    db.exec(
      'DROP TABLE xp_level_role_sweeps; ALTER TABLE xp_jobs DROP COLUMN role_ids_json; PRAGMA user_version=11;',
    );
    migrateXpDatabase(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 31);
    assert.deepEqual(
      db.prepare('SELECT * FROM xp_jobs ORDER BY id').all(),
      before,
    );
    assert.deepEqual(db.prepare('SELECT * FROM xp_ledger').all(), ledger);
    assert.deepEqual(store.profile(guildId, userId), profile);
    assert.equal(
      db.prepare('PRAGMA integrity_check').get().integrity_check,
      'ok',
    );
  });

  it('rolls back a late schema12 failure without losing jobs or rewriting balances', () => {
    store.checkIn(guildId, userId, now);
    const db = store.database;
    db.exec(
      'DROP TABLE xp_level_role_sweeps; ALTER TABLE xp_jobs DROP COLUMN role_ids_json; PRAGMA user_version=11; CREATE VIEW xp_level_role_sweeps AS SELECT 1;',
    );
    const before = db.prepare('SELECT * FROM xp_jobs ORDER BY id').all();
    const profile = store.profile(guildId, userId);
    assert.throws(() => migrateXpDatabase(db), /already exists/);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 11);
    assert.deepEqual(
      db.prepare('SELECT * FROM xp_jobs ORDER BY id').all(),
      before,
    );
    assert.deepEqual(store.profile(guildId, userId), profile);
    assert.equal(
      db
        .prepare("SELECT name FROM sqlite_master WHERE name='xp_jobs_next'")
        .get(),
      undefined,
    );
    db.exec('DROP VIEW xp_level_role_sweeps');
    migrateXpDatabase(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 31);
  });
});
