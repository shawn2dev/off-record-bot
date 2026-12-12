import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { CASINO_BAN_ROLE_ID } from '../src/xp-games.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { economyCommands, economyReply } from '../src/xp-economy-ui.js';
import { handleXpInteraction } from '../src/xp-bot.js';
import { MessageFlags } from 'discord.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';

const guildId = '111111111111111111';
const alice = '222222222222222222';
const bob = '333333333333333333';
const adminRole = '444444444444444444';
const commandRole = '777777777777777778';
const channelId = '555555555555555555';
const day = 86400000;
const human = (userId) => ({
  userId,
  roleIds: [],
  bot: false,
  joinedAt: 1,
  nickname: null,
  displayName: '회원',
});

describe('Persistent casino restrictions', () => {
  let store, economy, members, discord, now, sequence, roleCalls;
  const key = () => `casino-test:${++sequence}`;
  const makeEconomy = () =>
    new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      rng: () => 0,
    });
  const change = (userId, amountMilli) =>
    store.transaction(() =>
      store.applyXp(guildId, userId, amountMilli, {
        kind: 'adjust',
        key: key(),
        timestamp: now,
      }),
    );
  const grant = (userId = alice, input = {}) =>
    economy.execute('casinoban.grant', userId, { key: key(), ...input });
  const updateRole = (userId, present) => {
    const previous = structuredClone(members.get(userId));
    members.get(userId).roleIds = present ? [CASINO_BAN_ROLE_ID] : [];
    store.observeMemberRoles(guildId, userId, members.get(userId).roleIds, now);
    economy.memberUpdated(previous, structuredClone(members.get(userId)));
  };
  beforeEach(() => {
    now = Date.parse('2026-12-10T23:59:30+09:00');
    sequence = 0;
    roleCalls = [];
    store = new XpStore(':memory:');
    members = new Map([alice, bob, XP_OWNER_ID].map((id) => [id, human(id)]));
    for (const id of members.keys()) {
      store.activate(guildId, id, now, 1);
      change(id, 40000001);
    }
    discord = {
      member: async (id) => structuredClone(members.get(id) ?? null),
      roles: async () => [
        {
          id: CASINO_BAN_ROLE_ID,
          manageable: true,
          managed: false,
        },
        { id: adminRole, manageable: true, managed: false },
        { id: commandRole, manageable: true, managed: false },
      ],
      addRole: async (id, role, expected) => {
        expected.guard();
        roleCalls.push(['add', id]);
        members.get(id).roleIds = [
          ...new Set([...members.get(id).roleIds, role]),
        ];
      },
      removeRole: async (id, role, expected) => {
        expected.guard();
        roleCalls.push(['remove', id]);
        members.get(id).roleIds = members
          .get(id)
          .roleIds.filter((item) => item !== role);
      },
      pvpChannel: async () => {},
      pvpMessage: async () => ({ id: '666666666666666666' }),
    };
    economy = makeEconomy();
  });
  afterEach(async () => {
    await economy.close();
    store.close();
  });

  it('defaults to rolling 24 hours, rejects invalid days and cannot shorten an existing restriction', async () => {
    for (const days of [0, -1, 0.5, '2', Number.MAX_SAFE_INTEGER])
      await assert.rejects(grant(alice, { days }), {
        code: 'INVALID_CASINO_DAYS',
      });
    const granted = await grant();
    assert.equal(granted.expiresAt, now + day);
    assert.equal(granted.state, 'active');
    now += 30000;
    assert.equal(
      (await economy.execute('casinoban.status', alice)).remainingMs,
      day - 30000,
    );
    await assert.rejects(grant(alice, { days: 2 }), {
      code: 'CASINO_BAN_ALREADY',
    });
    now = granted.expiresAt - 1;
    await economy.casino.tick();
    assert.equal(roleCalls.length, 1);
    now += 1;
    await economy.casino.tick();
    assert.equal(economy.casino.get(alice), undefined);
    assert.deepEqual(members.get(alice).roleIds, []);
    assert.equal(store.member(guildId, alice).xp_milli, 40000001);
  });

  it('separates settings managers from command administrators and supports owner grants', async () => {
    await assert.rejects(grant(alice, { userId: bob }), { code: 'FORBIDDEN' });
    store.updateSettings(
      guildId,
      'access',
      {
        adminRoles: { [adminRole]: ['casinoban.manage'] },
      },
      0,
      human(XP_OWNER_ID),
      now,
    );
    members.get(alice).roleIds = [adminRole];
    await assert.rejects(grant(alice, { userId: bob }), { code: 'FORBIDDEN' });
    await economy.execute('settings.update', alice, {
      section: 'casinoban',
      version: 0,
      patch: { adminRoleIds: [commandRole] },
    });
    members.get(bob).roleIds = [commandRole];
    await assert.rejects(
      economy.execute('settings.update', bob, {
        section: 'casinoban',
        version: 1,
        patch: { adminRoleIds: [] },
      }),
      { code: 'FORBIDDEN' },
    );
    const result = await grant(bob, { userId: alice, days: 3 });
    assert.equal(result.expiresAt, now + 3 * day);
    await grant(XP_OWNER_ID, { userId: bob });
    await assert.rejects(economy.execute('casinoban.list', bob), {
      code: 'FORBIDDEN',
    });
    assert.equal(
      (await economy.execute('casinoban.list', alice)).items.length,
      2,
    );
  });

  it('accepts an explicit self target without command or dashboard administrator roles', async () => {
    const result = await grant(alice, { userId: alice });
    assert.equal(result.userId, alice);
    assert.equal(result.state, 'active');
    assert.deepEqual(members.get(alice).roleIds, [CASINO_BAN_ROLE_ID]);
  });

  it('validates administrator role settings and rejects the restriction role itself', () => {
    for (const adminRoleIds of [
      null,
      'invalid',
      [123],
      ['invalid'],
      [adminRole, adminRole],
      Array.from({ length: 101 }, (_, index) =>
        String(800000000000000000n + BigInt(index)),
      ),
    ])
      assert.throws(
        () =>
          store.updateSettings(
            guildId,
            'casinoban',
            { adminRoleIds },
            0,
            human(XP_OWNER_ID),
            now,
          ),
        { code: 'INVALID_SETTINGS' },
      );
    assert.throws(
      () =>
        store.updateSettings(
          guildId,
          'casinoban',
          { adminRoleIds: [CASINO_BAN_ROLE_ID] },
          0,
          human(XP_OWNER_ID),
          now,
        ),
      { code: 'CASINO_BAN_ROLE_CONFLICT' },
    );
  });

  for (const revoked of ['membership', 'settings'])
    it(`rechecks command administrator ${revoked} after asynchronous role lookups`, async () => {
      store.updateSettings(
        guildId,
        'casinoban',
        { adminRoleIds: [commandRole] },
        0,
        human(XP_OWNER_ID),
        now,
      );
      members.get(alice).roleIds = [commandRole];
      const roles = discord.roles;
      discord.roles = async () => {
        if (revoked === 'membership') members.get(alice).roleIds = [];
        else
          store.updateSettings(
            guildId,
            'casinoban',
            { adminRoleIds: [] },
            1,
            human(XP_OWNER_ID),
            now,
          );
        return roles();
      };
      await assert.rejects(grant(alice, { userId: bob }), {
        code: 'FORBIDDEN',
      });
      assert.equal(economy.casino.get(bob), undefined);
      assert.equal(roleCalls.length, 0);
    });

  it('reconciles manual indefinite grants/removals without inventing a deadline', async () => {
    updateRole(alice, true);
    const status = await economy.execute('casinoban.status', alice);
    assert.equal(status.remainingMs, null);
    assert.match(XP_KO.casinoStatus(status), /관리자 문의/);
    now += 365 * day;
    await economy.casino.tick();
    assert.equal(roleCalls.length, 0);
    updateRole(alice, false);
    assert.equal(economy.casino.get(alice), undefined);
    await assert.rejects(economy.execute('casinoban.status', alice), {
      code: 'CASINO_BAN_NOT_FOUND',
    });
  });

  it('blocks every casino entry point, including owner requests, without spending XP', async () => {
    for (const userId of [alice, XP_OWNER_ID]) {
      updateRole(userId, true);
      for (const game of ['slots', 'wheel', 'oddEven', 'dice']) {
        await assert.rejects(
          economy.execute(
            ['slots', 'wheel'].includes(game) ? 'game.play' : 'pvp.create',
            userId,
            { game, amount: 10, channelId, key: key() },
          ),
          { code: 'CASINO_BANNED' },
        );
      }
      assert.equal(store.member(guildId, userId).xp_milli, 40000001);
    }
  });

  it('cancels waiting PVP escrow and rejects restricted joiners', async () => {
    const match = await economy.execute('pvp.create', alice, {
      game: 'dice',
      amount: 100,
      channelId,
      key: key(),
    });
    updateRole(bob, true);
    await assert.rejects(
      economy.execute('pvp.join', bob, {
        id: match.id,
        roundIndex: match.roundIndex,
        channelId,
        key: key(),
      }),
      { code: 'CASINO_BANNED' },
    );
    updateRole(alice, true);
    assert.equal(economy.pvp.get(match.id).state, 'cancelled');
    assert.equal(store.member(guildId, alice).xp_milli, 40000001);
  });

  it('aborts an unrevealed solo game when a role arrives during animation', async () => {
    await assert.rejects(
      economy.execute(
        'game.play',
        alice,
        {
          game: 'slots',
          amount: 10,
          key: key(),
        },
        async (preview, signal, reveal) => {
          updateRole(alice, true);
          assert.equal(signal.aborted, true);
          reveal();
        },
      ),
      { code: 'GAME_TIMEOUT' },
    );
    assert.equal(store.member(guildId, alice).xp_milli, 40000001);
    assert.equal(store.gameRecords(guildId, alice).total.roundCount, 0);
  });

  it('charges the larger amount exactly once, including fractional half-balances', async () => {
    await grant();
    store.database
      .prepare('UPDATE xp_history_policy SET introduced_at=?')
      .run(now - 31 * day);
    store.database
      .prepare(
        'INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
      )
      .run(
        guildId,
        XP_OWNER_ID,
        'migration.resume',
        JSON.stringify({ epoch: 'a'.repeat(64), cutoverAt: now - 1 }),
        now,
      );
    const quote = await economy.execute('casinoban.quote', alice);
    assert.equal(quote.amountXp, 20000.001);
    const input = { quoteId: quote.quoteId, key: `casino:${quote.quoteId}` };
    const results = await Promise.all([
      economy.execute('casinoban.release', alice, input),
      economy.execute('casinoban.release', alice, input),
    ]);
    assert.ok(results.every((result) => !result.pending));
    assert.equal(
      (await economy.execute('casinoban.release', alice, input)).amountXp,
      20000.001,
    );
    assert.equal(store.profile(guildId, alice).xp, 20000);
    assert.equal(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_ledger WHERE kind='casino_release'",
        )
        .get().n,
      1,
    );
    assert.equal(roleCalls.filter(([action]) => action === 'remove').length, 1);
  });

  for (const [balanceMilli, chargeMilli, display] of [
    [0, 0, '0'],
    [1, 1, '0.001'],
    [5000000, 5000000, '5,000'],
    [10000000, 10000000, '10,000'],
    [11000000, 10000000, '10,000'],
    [20000000, 10000000, '10,000'],
    [21000000, 10500000, '10,500'],
  ])
    it(`previews and charges ${chargeMilli / 1000} XP for a ${balanceMilli / 1000} XP balance`, async () => {
      change(alice, balanceMilli - 40000001);
      await grant();
      const preview = await economyReply(economy, {
        id: ((BigInt(now) - 1420070400000n) << 22n).toString(),
        user: { id: alice },
        commandName: '카지노금지',
        options: {
          getInteger: () => null,
          getUser: () => null,
          getString: () => 'release',
        },
      });
      assert.ok(
        preview.content.startsWith(`조기 해제 예상 비용: **${display} xp**`),
      );
      assert.equal(store.member(guildId, alice).xp_milli, balanceMilli);
      const confirmation = {
        user: { id: alice },
        customId: preview.components[0].components[0].custom_id,
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const released = await economyReply(economy, confirmation);
        assert.ok(released.content.startsWith(`${display} xp를 지불했습니다.`));
        assert.equal(
          store.member(guildId, alice).xp_milli,
          balanceMilli - chargeMilli,
        );
      }
      assert.equal(economy.casino.get(alice), undefined);
      assert.ok(!members.get(alice).roleIds.includes(CASINO_BAN_ROLE_ID));
      assert.equal(
        roleCalls.filter(([action]) => action === 'remove').length,
        1,
      );
    });

  it('requires a new capped quote when a low balance changes before confirmation', async () => {
    change(alice, -35000001);
    await grant();
    const quote = await economy.execute('casinoban.quote', alice);
    assert.equal(quote.amountXp, 5000);
    for (const delta of [1000, -2000]) {
      change(alice, delta);
      const before = store.member(guildId, alice).xp_milli;
      await assert.rejects(
        economy.execute('casinoban.release', alice, {
          quoteId: quote.quoteId,
          key: key(),
        }),
        { code: 'CASINO_QUOTE_STALE' },
      );
      assert.equal(store.member(guildId, alice).xp_milli, before);
      assert.equal(economy.casino.get(alice).state, 'active');
    }
  });

  it('rejects changed prices, foreign, cancelled, expired and removed-role confirmations', async () => {
    await grant();
    let quote = await economy.execute('casinoban.quote', alice);
    const release = (who = alice) =>
      economy.execute('casinoban.release', who, {
        quoteId: quote.quoteId,
        key: key(),
      });
    await assert.rejects(release(bob), { code: 'CASINO_QUOTE_STALE' });
    change(alice, 1000000);
    await assert.rejects(release(), { code: 'CASINO_QUOTE_STALE' });
    quote = await economy.execute('casinoban.quote', alice);
    await economy.execute('casinoban.cancel', alice, {
      quoteId: quote.quoteId,
    });
    await assert.rejects(release(), { code: 'CASINO_QUOTE_STALE' });
    quote = await economy.execute('casinoban.quote', alice);
    now = quote.expiresAt;
    await assert.rejects(release(), { code: 'CASINO_QUOTE_STALE' });
    quote = await economy.execute('casinoban.quote', alice);
    updateRole(alice, false);
    await assert.rejects(release(), { code: 'CASINO_QUOTE_STALE' });
    assert.equal(store.member(guildId, alice).xp_milli, 41000001);
  });

  it('rejects a second quote after release and allows paid release of indefinite restrictions', async () => {
    updateRole(alice, true);
    const first = await economy.execute('casinoban.quote', alice);
    const second = await economy.execute('casinoban.quote', alice);
    await economy.execute('casinoban.release', alice, {
      quoteId: first.quoteId,
      key: key(),
    });
    await assert.rejects(
      economy.execute('casinoban.release', alice, {
        quoteId: second.quoteId,
        key: key(),
      }),
      { code: 'CASINO_QUOTE_STALE' },
    );
    assert.equal(store.profile(guildId, alice).xp, 20000);
  });

  it('persists paid removal across database restarts and retries without charging again', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'offrecord-casino-'));
    try {
      await economy.close();
      store.close();
      store = new XpStore(join(directory, 'xp.sqlite'));
      for (const id of members.keys()) {
        store.activate(guildId, id, now, 1);
        change(id, 40000001);
      }
      economy = makeEconomy();
      await grant();
      const quote = await economy.execute('casinoban.quote', alice);
      const input = { quoteId: quote.quoteId, key: key() };
      const remove = discord.removeRole;
      discord.removeRole = async () => {
        throw new Error('test Discord outage');
      };
      const pending = await economy.execute('casinoban.release', alice, input);
      assert.equal(pending.pending, true);
      assert.equal(economy.casino.get(alice).error_code, 'DISCORD_UNAVAILABLE');
      await economy.close();
      store.close();
      store = new XpStore(join(directory, 'xp.sqlite'));
      economy = makeEconomy();
      economy.casino.reconcile([...members.values()]);
      assert.equal(economy.casino.get(alice).state, 'removing');
      discord.removeRole = remove;
      now += 1000;
      await economy.casino.tick();
      assert.equal(economy.casino.get(alice), undefined);
      const retry = await economy.execute('casinoban.release', alice, input);
      assert.equal(retry.pending, false);
      assert.equal(store.profile(guildId, alice).xp, 20000);
      assert.equal(
        store.database.prepare('PRAGMA integrity_check').get().integrity_check,
        'ok',
      );
    } finally {
      await economy.close();
      store.close();
      store = new XpStore(':memory:');
      economy = makeEconomy();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('recovers overdue timed grants and manual changes from the startup snapshot', async () => {
    await grant();
    const expiresAt = economy.casino.get(alice).expires_at;
    await economy.close();
    now = expiresAt + 1000;
    economy = makeEconomy();
    members.get(bob).roleIds = [CASINO_BAN_ROLE_ID];
    economy.casino.reconcile([...members.values()]);
    assert.equal(economy.casino.get(alice).expires_at, expiresAt);
    assert.equal(economy.casino.get(bob).expires_at, null);
    await economy.casino.tick();
    assert.equal(economy.casino.get(alice), undefined);
    members.get(bob).roleIds = [];
    economy.casino.reconcile([...members.values()]);
    assert.equal(economy.casino.get(bob), undefined);
  });

  it('does not let a stale member fetch erase a newer same-timestamp role restriction', async () => {
    const member = discord.member;
    let injected = false;
    discord.member = async (id) => {
      const snapshot = await member(id);
      if (id === alice && !injected) {
        injected = true;
        updateRole(alice, true);
      }
      return snapshot;
    };
    await assert.rejects(
      economy.execute('game.play', alice, {
        game: 'slots',
        amount: 10,
        key: key(),
      }),
      { code: 'GAME_TIMEOUT' },
    );
    assert.equal(economy.casino.get(alice).expires_at, null);
    assert.equal(store.member(guildId, alice).xp_milli, 40000001);
    await assert.rejects(
      economy.execute('game.play', alice, {
        game: 'slots',
        amount: 10,
        key: key(),
      }),
      { code: 'CASINO_BANNED' },
    );
  });

  it('keeps failed grants durable, blocks games immediately and recovers without extending the deadline', async () => {
    const addRole = discord.addRole;
    discord.addRole = async () => {
      throw Object.assign(new Error('test role permission failure'), {
        retryAfter: 15000,
      });
    };
    const granted = await grant();
    assert.equal(granted.state, 'granting');
    assert.equal(economy.casino.get(alice).error_code, 'DISCORD_UNAVAILABLE');
    await assert.rejects(
      economy.execute('game.play', alice, {
        game: 'slots',
        amount: 10,
        key: key(),
      }),
      { code: 'CASINO_BANNED' },
    );
    now += 1000;
    discord.addRole = addRole;
    await economy.casino.tick();
    assert.equal(economy.casino.get(alice).state, 'granting');
    now += 14000;
    await economy.casino.tick();
    assert.equal(economy.casino.get(alice).state, 'active');
    assert.equal(economy.casino.get(alice).error_code, null);
    assert.equal(economy.casino.get(alice).expires_at, granted.expiresAt);
    updateRole(alice, false);
    assert.equal(economy.casino.get(alice), undefined);
  });

  it('keeps the expiry schedule when a Gateway grant confirmation precedes a failed verification read', async () => {
    const addRole = discord.addRole;
    const member = discord.member;
    let confirmed = false;
    discord.addRole = async (...args) => {
      await addRole(...args);
      economy.casino.observe(members.get(alice));
      confirmed = true;
    };
    discord.member = async (id) => {
      if (confirmed) throw new Error('test verification outage');
      return member(id);
    };
    const result = await grant();
    assert.equal(result.state, 'active');
    const saved = economy.casino.get(alice);
    assert.equal(saved.error_code, null);
    assert.equal(saved.next_attempt_at, result.expiresAt);
    now += 1000;
    await economy.casino.tick();
    assert.equal(roleCalls.length, 1);
  });

  it('rolls back payment when persistence fails and never charges an expired restriction', async () => {
    await grant();
    const quote = await economy.execute('casinoban.quote', alice);
    store.database.exec(`CREATE TRIGGER reject_casino_release
      BEFORE UPDATE ON xp_casino_bans WHEN NEW.state = 'removing'
      BEGIN SELECT RAISE(ABORT, 'test persistence failure'); END;`);
    await assert.rejects(
      economy.execute('casinoban.release', alice, {
        quoteId: quote.quoteId,
        key: key(),
      }),
      /test persistence failure/,
    );
    assert.equal(store.member(guildId, alice).xp_milli, 40000001);
    assert.equal(economy.casino.get(alice).state, 'active');
    store.database.exec('DROP TRIGGER reject_casino_release');
    now = economy.casino.get(alice).expires_at;
    await assert.rejects(
      economy.execute('casinoban.release', alice, {
        quoteId: quote.quoteId,
        key: key(),
      }),
      { code: 'CASINO_QUOTE_STALE' },
    );
    await economy.casino.tick();
    assert.equal(store.member(guildId, alice).xp_milli, 40000001);
  });

  it('paginates guild-scoped holders with names and clears deleted roles', async () => {
    for (let index = 0; index < 51; index += 1) {
      const userId = String(700000000000000000n + BigInt(index));
      economy.casino.observe({ userId, roleIds: [CASINO_BAN_ROLE_ID] });
    }
    store.rememberMemberNames(guildId, [
      { userId: '700000000000000000', displayName: '대상 회원' },
    ]);
    store.database
      .prepare(
        `INSERT INTO xp_casino_bans
      (id, guild_id, user_id, state, created_at) VALUES ('foreign', 'other', ?, 'active', 0)`,
      )
      .run(alice);
    const first = await economy.execute('casinoban.list', XP_OWNER_ID);
    assert.equal(first.items.length, 50);
    assert.equal(first.items[0].displayName, '대상 회원');
    const next = await economy.execute('casinoban.list', XP_OWNER_ID, {
      after: first.nextCursor,
    });
    assert.equal(next.items.length, 1);
    assert.equal(next.nextCursor, null);
    await assert.rejects(
      economy.execute('casinoban.list', XP_OWNER_ID, { after: 'bad' }),
      { code: 'INVALID_CURSOR' },
    );
    economy.casino.roleDeleted();
    assert.equal(
      (await economy.execute('casinoban.list', XP_OWNER_ID)).items.length,
      0,
    );
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_casino_bans').get()
        .n,
      1,
    );
  });

  it('migrates schema14 atomically without changing existing balances or ledger entries', () => {
    const db = store.database;
    const balances = db.prepare('SELECT * FROM xp_members').all();
    const ledger = db.prepare('SELECT * FROM xp_ledger').all();
    db.exec(`DROP TABLE xp_casino_quotes; DROP TABLE xp_casino_bans;
      PRAGMA user_version=14; CREATE VIEW xp_casino_quotes AS SELECT 1;`);
    assert.throws(() => migrateXpDatabase(db));
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 14);
    assert.equal(
      db
        .prepare("SELECT name FROM sqlite_master WHERE name='xp_casino_bans'")
        .get(),
      undefined,
    );
    db.exec('DROP VIEW xp_casino_quotes');
    migrateXpDatabase(db);
    migrateXpDatabase(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 16);
    assert.deepEqual(db.prepare('SELECT * FROM xp_members').all(), balances);
    assert.deepEqual(db.prepare('SELECT * FROM xp_ledger').all(), ledger);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM xp_casino_bans').get().n,
      0,
    );
  });

  for (const action of [null, 'remaining'])
    it(`acknowledges casino ${action ?? 'grant'} commands publicly`, async () => {
      if (action) await grant();
      let acknowledgement = 'not-called';
      let response;
      const interaction = {
        id: ((BigInt(now) - 1420070400000n) << 22n).toString(),
        guildId,
        user: { id: alice },
        commandName: '카지노금지',
        isChatInputCommand: () => true,
        options: {
          getInteger: () => null,
          getUser: () => (action ? null : { id: alice }),
          getString: () => action,
        },
        async deferReply(value) {
          acknowledgement = value;
          this.deferred = true;
        },
        async editReply(value) {
          response = value;
          return {};
        },
      };
      await handleXpInteraction(
        interaction,
        store,
        { guildId, active: true },
        () => false,
        economy,
      );
      assert.equal(acknowledgement, undefined);
      if (action) assert.match(response.content, /카지노 금지 남은기간/);
      else
        assert.equal(
          response.content,
          `<@${alice}>에게 <@&${CASINO_BAN_ROLE_ID}>을 부여했습니다\n종료: <t:${Math.floor((now + day) / 1000)}:F>`,
        );
      assert.deepEqual(response.allowedMentions.parse, []);
    });

  it('shows the target, role and original expiry for a pending grant without claiming success', async () => {
    discord.addRole = async () => {
      throw new Error('test role permission failure');
    };
    const reply = await economyReply(economy, {
      id: ((BigInt(now) - 1420070400000n) << 22n).toString(),
      user: { id: XP_OWNER_ID },
      commandName: '카지노금지',
      options: {
        getInteger: () => 3,
        getUser: () => ({ id: bob }),
        getString: () => null,
      },
    });
    assert.equal(
      reply.content,
      `<@${bob}>에게 <@&${CASINO_BAN_ROLE_ID}> 부여 요청을 접수했습니다. 역할 부여를 자동으로 재시도합니다.\n종료: <t:${Math.floor((now + 3 * day) / 1000)}:F>`,
    );
    assert.deepEqual(reply.allowedMentions.parse, []);
    assert.equal(economy.casino.get(bob).state, 'granting');
  });

  it('routes Korean release commands, shows a confirmation first and acknowledges it privately', async () => {
    const command = economyCommands().find(
      (item) => item.name === '카지노금지',
    );
    assert.deepEqual(
      command.options.map((option) => option.name),
      ['기간', '대상', '옵션'],
    );
    assert.equal(command.options[0].min_value, 1);
    const interaction = {
      id: '777777777777777777',
      guildId,
      channelId,
      user: { id: alice },
      commandName: '카지노금지',
      isChatInputCommand: () => true,
      options: {
        getInteger: () => null,
        getUser: () => null,
        getString: () => 'release',
      },
    };
    updateRole(alice, true);
    const preview = await economyReply(economy, interaction);
    assert.match(preview.content, /20,000.001 xp/);
    assert.equal(store.member(guildId, alice).xp_milli, 40000001);
    let flags;
    let final;
    interaction.deferReply = async (value) => {
      flags = value.flags;
      interaction.deferred = true;
    };
    interaction.editReply = async (value) => {
      final = value;
      return {};
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    assert.equal(flags, MessageFlags.Ephemeral);
    assert.match(final.content, /예상 비용/);
    const confirm = preview.components[0].components[0].custom_id;
    const other = await economyReply(economy, {
      user: { id: bob },
      customId: confirm,
    });
    assert.equal(other.content, XP_KO.componentOtherUser);
    const done = await economyReply(economy, {
      user: { id: alice },
      customId: confirm,
    });
    assert.match(done.content, /해제되었습니다/);
  });
});
