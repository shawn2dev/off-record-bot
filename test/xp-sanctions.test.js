import assert from 'node:assert/strict';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { MessageFlags } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XpError } from '../src/xp-errors.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { XpApi } from '../src/xp-api.js';
import { createXpDiscord } from '../src/xp-discord.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import {
  sanctionCommands,
  handleSanctionInteraction,
} from '../src/xp-sanctions-ui.js';

const guildId = '111111111111111111';
const actorId = '222222222222222222';
const targetId = '333333333333333333';
const staffRole = '444444444444444444';
describe('Warning and server sanctions', () => {
  let store, economy, members, calls, now, sequence;
  const requestId = () =>
    String(((BigInt(now) - 1420070400000n) << 22n) + BigInt(++sequence));
  const input = (amount = 1) => ({
    userId: targetId,
    amount,
    reason: '테스트 사유',
    requestId: requestId(),
  });
  const warningInteraction = (
    warningType = null,
    amount = 2,
    reason = '테스트 사유',
  ) => ({
    id: requestId(),
    guildId,
    user: { id: actorId },
    commandName: '경고',
    options: {
      getUser: () => ({ id: targetId }),
      getInteger: () => amount,
      getString: (name) => (name === '종류' ? warningType : reason),
    },
    async deferReply(value) {
      this.deferred = true;
      this.flags = value.flags;
    },
    async editReply(value) {
      this.response = value;
    },
  });
  const execute = async (command, value = input()) =>
    economy.sanctions.execute(command, await economy.trusted(actorId), value);
  const save = (patch, applyExisting = false) =>
    economy.execute('settings.update', XP_OWNER_ID, {
      section: 'sanctions',
      version: store.settings(guildId, 'sanctions').version,
      patch,
      applyExisting,
    });
  beforeEach(() => {
    now = Date.UTC(2026, 11, 26);
    sequence = 0;
    store = new XpStore(':memory:');
    calls = [];
    members = new Map(
      [XP_OWNER_ID, actorId, targetId].map((userId) => [
        userId,
        {
          userId,
          roleIds: [],
          joinedAt: 1,
          bot: false,
          displayName: '회원',
        },
      ]),
    );
    for (const userId of members.keys())
      store.activate(guildId, userId, now, 1);
    economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      discord: {
        member: async (id) => structuredClone(members.get(id) ?? null),
        roles: async () => [{ id: staffRole, name: '관리 역할' }],
        sanction: async (kind, id, reason, guard) => {
          guard();
          calls.push({ kind, id, reason });
        },
      },
    });
  });
  afterEach(async () => {
    await economy.close();
    store.close();
  });

  it('migrates schema30 transactionally without changing existing records and recovers a failed creation', () => {
    const db = store.database;
    const snapshot = () =>
      ['xp_members', 'xp_ledger', 'xp_settings'].map((name) =>
        db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all(),
      );
    const before = snapshot();
    db.exec(`DROP TABLE xp_sanction_counts; DROP TABLE xp_sanction_events;
      PRAGMA user_version=30; CREATE VIEW xp_sanction_events AS SELECT 1;`);
    assert.throws(() => migrateXpDatabase(db), /views may not be indexed/);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 30);
    assert.deepEqual(snapshot(), before);
    db.exec('DROP VIEW xp_sanction_events');
    migrateXpDatabase(db);
    migrateXpDatabase(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 32);
    assert.deepEqual(snapshot(), before);
  });

  it('upgrades schema31 without changing ordinary counts, event inputs or pending sanctions', async () => {
    await execute('warn', input(3));
    economy.sanctions.queueBan(
      actorId,
      targetId,
      'migration-pending',
      3,
      'SANCTION_THRESHOLD_REACHED',
    );
    const db = store.database;
    db.exec(`ALTER TABLE xp_sanction_counts DROP COLUMN verbal_count;
      ALTER TABLE xp_sanction_events DROP COLUMN warning_type; PRAGMA user_version=31;`);
    const beforeCount = db.prepare('SELECT * FROM xp_sanction_counts').get();
    const beforeEvents = db
      .prepare('SELECT * FROM xp_sanction_events ORDER BY id')
      .all();
    migrateXpDatabase(db);
    migrateXpDatabase(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 32);
    assert.deepEqual(
      { ...db.prepare('SELECT * FROM xp_sanction_counts').get() },
      {
        ...beforeCount,
        verbal_count: 0,
      },
    );
    assert.deepEqual(
      db
        .prepare('SELECT * FROM xp_sanction_events ORDER BY id')
        .all()
        .map((event) => ({ ...event })),
      beforeEvents.map((event) => ({ ...event, warning_type: 'warn' })),
    );
  });

  it('protects Discord owner and hierarchy, verifies bans and preserves message history', async () => {
    let banned = false;
    let kickable = false;
    let banOptions;
    const guild = {
      available: true,
      ownerId: XP_OWNER_ID,
      members: {
        fetch: async () => ({ kickable, bannable: true, joinedTimestamp: 2 }),
        fetchMe: async () => ({ permissions: { has: () => true } }),
        kick: async () => {
          calls.push('kick');
        },
        ban: async (id, options) => {
          banOptions = options;
          banned = true;
        },
      },
      bans: {
        fetch: async (options) => {
          assert.deepEqual(options, {
            user: targetId,
            force: true,
            cache: false,
          });
          if (!banned)
            throw Object.assign(new Error('Unknown ban'), { code: 10026 });
          return {};
        },
      },
    };
    const discord = createXpDiscord(
      {
        user: { id: '777777777777777777' },
        isReady: () => true,
        guilds: { cache: new Map([[guildId, guild]]) },
      },
      guildId,
      store,
    );
    const guard = () => {};
    await assert.rejects(discord.sanction('ban', XP_OWNER_ID, 'ban', guard), {
      code: 'SANCTION_TARGET_PROTECTED',
    });
    await assert.rejects(discord.sanction('kick', targetId, 'kick', guard), {
      code: 'SANCTION_TARGET_PROTECTED',
    });
    kickable = true;
    await assert.rejects(
      discord.sanction('kick', targetId, 'kick', guard, { joinedAt: 1 }),
      { code: 'SANCTION_TARGET_CHANGED' },
    );
    await discord.sanction('kick', targetId, 'kick', guard);
    assert.deepEqual(calls, ['kick']);
    await discord.sanction('ban', targetId, 'ban', guard);
    assert.equal(banned, true);
    assert.equal(banOptions.deleteMessageSeconds, 0);
    const original = banOptions;
    await discord.sanction('ban', targetId, 'ban', guard);
    assert.equal(banOptions, original);
  });

  it('keeps warning counts and reasons durable without touching XP and never deducts below zero', async () => {
    const balance = store.member(guildId, targetId).xp_milli;
    assert.equal((await execute('warn', input(4))).countAfter, 4);
    assert.equal((await execute('deduct', input(2))).countAfter, 2);
    await assert.rejects(execute('deduct', input(3)), {
      code: 'SANCTION_DEDUCT_EXCESS',
    });
    const record = await execute('check', { userId: targetId });
    assert.equal(record.count, 2);
    assert.deepEqual(
      record.items.map((item) => [item.kind, item.amount, item.reason]),
      [
        ['deduct', 2, '테스트 사유'],
        ['warn', 4, '테스트 사유'],
      ],
    );
    assert.equal(store.member(guildId, targetId).xp_milli, balance);
    assert.equal(calls.length, 0);
  });

  it('applies role restrictions to every command while an empty list permits everyone', async () => {
    const commandRoles = Object.fromEntries(
      ['warn', 'deduct', 'kick', 'ban', 'check'].map((key) => [
        key,
        [staffRole],
      ]),
    );
    await save({ commandRoles });
    for (const key of Object.keys(commandRoles)) {
      await assert.rejects(execute(key), { code: 'SANCTION_FORBIDDEN' });
    }
    members.get(actorId).roleIds = [staffRole];
    assert.equal((await execute('warn')).countAfter, 1);
    members.get(actorId).roleIds = [];
    await save({ commandRoles: { ...commandRoles, warn: [] } });
    assert.equal((await execute('warn')).countAfter, 2);
    assert.equal(calls.length, 0);
  });

  it('isolates verbal warnings and deductions from ordinary counts and automatic bans', async () => {
    const balance = store.member(guildId, targetId).xp_milli;
    await save({ banThreshold: 2 });
    await execute('warn');
    const verbal = { ...input(5), warningType: 'verbal' };
    const results = await Promise.all([
      execute('warn', verbal),
      execute('warn', verbal),
    ]);
    assert.equal(results[0].warningType, 'verbal');
    assert.equal(results[0].countAfter, 5);
    assert.equal(results[0].automatic, null);
    await assert.rejects(execute('warn', { ...verbal, warningType: 'warn' }), {
      code: 'STALE_REQUEST',
    });
    assert.equal((await save({ banThreshold: 2 }, true)).queuedBans, 0);
    await assert.rejects(
      execute('deduct', { ...input(6), warningType: 'verbal' }),
      {
        code: 'SANCTION_DEDUCT_EXCESS',
      },
    );
    await assert.rejects(
      execute('warn', { ...input(), warningType: 'unknown' }),
      {
        code: 'SANCTION_INVALID',
      },
    );
    await execute('deduct', { ...input(3), warningType: 'verbal' });
    const record = await execute('check', { userId: targetId });
    assert.equal(record.count, 1);
    assert.equal(economy.sanctions.count(targetId, 'verbal'), 2);
    assert.ok(!('verbalCount' in record));
    assert.equal(record.items[0].warningType, 'warn');
    assert.equal(record.items[0].kind, 'warn');
    assert.equal(calls.length, 0);
    assert.equal((await execute('warn')).automatic.state, 'succeeded');
    await execute('deduct');
    assert.equal(economy.sanctions.count(targetId), 1);
    assert.equal(economy.sanctions.count(targetId, 'verbal'), 2);
    assert.equal(calls.length, 1);
    assert.equal(store.member(guildId, targetId).xp_milli, balance);
  });

  it('shows verbal checks only to selected actor roles and keeps ordinary command restrictions', async () => {
    await execute('warn', input(2));
    await execute('warn', {
      ...input(3),
      warningType: 'verbal',
      reason: '관리자 구두 사유',
    });
    await execute('deduct', {
      ...input(),
      warningType: 'verbal',
      reason: '관리자 구두 차감',
    });
    await save({ verbalCheckRoles: [staffRole] });
    members.get(targetId).roleIds = [staffRole];
    const ordinary = await execute('check', {
      userId: targetId,
      includeVerbal: true,
    });
    assert.ok(!('verbalCount' in ordinary));
    assert.ok(ordinary.items.every((event) => event.warningType === 'warn'));
    members.get(actorId).roleIds = [staffRole];
    const interaction = {
      ...warningInteraction(),
      commandName: '경고확인',
      options: { getUser: () => ({ id: targetId }) },
    };
    await handleSanctionInteraction(
      economy.sanctions,
      interaction,
      { active: true },
      () => false,
    );
    const [embed] = interaction.response.embeds;
    assert.equal(interaction.flags, MessageFlags.Ephemeral);
    assert.deepEqual(embed.fields[2], {
      name: '현재 구두경고',
      value: '2개',
      inline: false,
    });
    assert.ok(
      embed.fields.some((field) => field.name.startsWith('구두경고 ·')),
    );
    assert.ok(
      embed.fields.some((field) => field.name.startsWith('구두경고차감 ·')),
    );
    assert.ok(JSON.stringify(embed).includes('관리자 구두 사유'));
    assert.deepEqual(interaction.response.allowedMentions, { parse: [] });
    const empty = {
      ...warningInteraction(),
      commandName: '경고확인',
      options: { getUser: () => null },
    };
    await handleSanctionInteraction(
      economy.sanctions,
      empty,
      { active: true },
      () => false,
    );
    assert.equal(empty.response.embeds[0].fields[2].value, '0개');
    members.get(actorId).roleIds = [];
    const revoked = await execute('check', { userId: targetId });
    assert.ok(!('verbalCount' in revoked));
    assert.ok(revoked.items.every((event) => event.warningType === 'warn'));
    members.get(actorId).roleIds = [staffRole];
    await save({ verbalCheckRoles: [] });
    assert.ok(
      !('verbalCount' in (await execute('check', { userId: targetId }))),
    );
    const otherRole = '555555555555555555';
    economy.discord.roles = async () => [{ id: staffRole }, { id: otherRole }];
    await save({
      verbalCheckRoles: [staffRole],
      commandRoles: {
        ...store.settings(guildId, 'sanctions').value.commandRoles,
        check: [otherRole],
      },
    });
    await assert.rejects(execute('check', { userId: targetId }), {
      code: 'SANCTION_FORBIDDEN',
    });
    await assert.rejects(
      economy.sanctions.execute('check', await economy.trusted(XP_OWNER_ID), {
        userId: targetId,
      }),
      { code: 'SANCTION_FORBIDDEN' },
    );
  });

  it('defaults legacy viewer settings to nobody without rewriting rows and validates saved role lists', async () => {
    const legacy = {
      banThreshold: 5,
      commandRoles: Object.fromEntries(
        ['warn', 'deduct', 'kick', 'ban', 'check'].map((key) => [key, []]),
      ),
    };
    const raw = JSON.stringify(legacy);
    const db = store.database;
    db.prepare(
      'INSERT OR REPLACE INTO xp_settings(guild_id,section,version,value_json,updated_at,updated_by) VALUES(?,?,?,?,?,?)',
    ).run(guildId, 'sanctions', 7, raw, now, XP_OWNER_ID);
    const read = store.settings(guildId, 'sanctions');
    assert.equal(read.version, 7);
    assert.deepEqual(read.value, { ...legacy, verbalCheckRoles: [] });
    assert.equal(
      db
        .prepare("SELECT value_json FROM xp_settings WHERE section='sanctions'")
        .get().value_json,
      raw,
    );
    for (const value of [
      null,
      'invalid',
      ['invalid'],
      [staffRole, staffRole],
      Array.from({ length: 101 }, (_, index) =>
        String(500000000000000000n + BigInt(index)),
      ),
    ]) {
      await assert.rejects(save({ verbalCheckRoles: value }), {
        code: 'INVALID_SETTINGS',
      });
    }
    await assert.rejects(save({ verbalCheckRoles: ['999999999999999999'] }), {
      code: 'SANCTION_ROLE_MISSING',
    });
    assert.equal(store.settings(guildId, 'sanctions').version, 7);
    await save({ verbalCheckRoles: [staffRole] });
    const saved = store.settings(guildId, 'sanctions');
    assert.equal(saved.version, 8);
    assert.deepEqual(saved.value, { ...legacy, verbalCheckRoles: [staffRole] });
  });

  it('deduplicates simultaneous deliveries and rejects reuse of an interaction for different data', async () => {
    const value = input(3);
    await Promise.all([execute('warn', value), execute('warn', value)]);
    assert.equal(economy.sanctions.count(targetId), 3);
    assert.equal(
      (await execute('check', { userId: targetId })).items.length,
      1,
    );
    await assert.rejects(execute('warn', { ...value, amount: 4 }), {
      code: 'STALE_REQUEST',
    });
  });

  it('automatically bans at the exact threshold and preserves the warning after a delivery failure', async () => {
    await save({ banThreshold: 3 });
    await execute('warn', input(2));
    assert.equal(calls.length, 0);
    economy.discord.sanction = async () => {
      throw new XpError('SANCTION_TARGET_PROTECTED');
    };
    const failed = await execute('warn');
    assert.equal(failed.countAfter, 3);
    assert.equal(failed.automatic.state, 'failed');
    assert.equal(failed.automatic.errorCode, 'SANCTION_TARGET_PROTECTED');
    assert.equal(economy.sanctions.count(targetId), 3);
    const history = economy.sanctions.history();
    assert.ok(
      history.items.some(
        (item) => item.kind === 'auto-ban' && item.state === 'failed',
      ),
    );
    economy.discord.sanction = async (kind, id, reason, guard) => {
      guard();
      calls.push({ kind, id });
    };
    await economy.execute('sanctions.retry', XP_OWNER_ID, {
      id: failed.automatic.id,
    });
    await economy.sanctions.tick();
    assert.equal(
      economy.sanctions.event(failed.automatic.id).state,
      'succeeded',
    );
    assert.equal(calls.length, 1);
  });

  it('changes existing-member enforcement only on an explicit settings choice and drains one ban per tick', async () => {
    await execute('warn', input(5));
    await execute('warn', { ...input(3), userId: actorId });
    await save({ banThreshold: 3 });
    await economy.sanctions.tick();
    assert.equal(calls.length, 0);
    const saved = await save({ banThreshold: 3 }, true);
    assert.equal(saved.queuedBans, 2);
    await economy.sanctions.tick();
    assert.equal(calls.length, 1);
    await economy.sanctions.tick();
    assert.equal(calls.length, 2);
  });

  it('cancels pending automatic bans after deduction or disabling the threshold', async () => {
    await execute('warn', input(3));
    await save({ banThreshold: 3 }, true);
    await execute('deduct', input(1));
    await economy.sanctions.tick();
    assert.equal(calls.length, 0);
    assert.ok(
      economy.sanctions
        .history()
        .items.some((item) => item.state === 'cancelled'),
    );
    await execute('warn', input(3));
    calls.length = 0;
    await save({ banThreshold: 3 }, true);
    await save({ banThreshold: 0 });
    await economy.sanctions.tick();
    assert.equal(calls.length, 0);
  });

  it('kicks and bans once per request and keeps explicit failures out of success replies', async () => {
    for (const command of ['kick', 'ban']) {
      const value = { userId: targetId, requestId: requestId() };
      assert.equal((await execute(command, value)).state, 'succeeded');
      await execute(command, value);
    }
    assert.deepEqual(
      calls.map(({ kind }) => kind),
      ['kick', 'ban'],
    );
    economy.discord.sanction = async () => {
      throw new Error('Simulated Discord outage');
    };
    const failed = await execute('ban', {
      userId: targetId,
      requestId: requestId(),
    });
    assert.equal(failed.state, 'failed');
    assert.ok(XP_KO.sanctions.result(failed, 'ban').includes('실패'));
  });

  it('ranks only current members with warnings and paginates ties without dropping any rows', () => {
    for (let index = 0; index < 52; index += 1) {
      const id = String(500000000000000000n + BigInt(index));
      store.activate(guildId, id, now, 1);
      store.database
        .prepare(
          'INSERT INTO xp_sanction_counts(guild_id,user_id,count,updated_at) VALUES(?,?,?,?)',
        )
        .run(guildId, id, index === 0 ? 10 : 2, now);
    }
    store.database
      .prepare(
        'INSERT INTO xp_sanction_counts(guild_id,user_id,count,updated_at) VALUES(?,?,?,?)',
      )
      .run(guildId, targetId, 0, now);
    store.database
      .prepare('UPDATE xp_members SET active=0 WHERE guild_id=? AND user_id=?')
      .run(guildId, '500000000000000051');
    const first = economy.sanctions.list();
    const second = economy.sanctions.list(first.nextCursor);
    assert.equal(first.items[0].count, 10);
    assert.equal(first.items.length, 50);
    assert.equal(second.items.length, 1);
    assert.equal(
      new Set([...first.items, ...second.items].map(({ userId }) => userId))
        .size,
      51,
    );
    assert.equal(second.nextCursor, null);
  });

  it('exposes independently authorized API lists and accepts retroactivity only on sanctions settings', async () => {
    await execute('warn');
    await execute('warn', {
      ...input(4),
      warningType: 'verbal',
      userId: actorId,
    });
    const api = {
      economy,
      store,
      config: { guildId },
      clock: () => now,
      discord: economy.discord,
      available() {},
    };
    const context = {
      actor: { userId: XP_OWNER_ID, roleIds: [] },
      member: members.get(XP_OWNER_ID),
    };
    const route = (method, path, body = null, actor = context) =>
      XpApi.prototype.route.call(
        api,
        method,
        new URL(path, 'https://api.test'),
        body,
        actor,
      );
    assert.equal((await route('GET', '/api/sanctions')).items[0].count, 1);
    assert.deepEqual(
      (
        await route(
          'GET',
          '/api/sanctions?limit=1&count=0&userId=111111111111111111',
        )
      ).items.map(({ userId, count, verbalCount }) => ({
        userId,
        count,
        verbalCount,
      })),
      [{ userId: actorId, count: 0, verbalCount: 4 }],
    );
    assert.equal(
      (await route('GET', '/api/sanctions?count=0&userId=222222222222222222'))
        .items.length,
      0,
    );
    assert.equal(
      (await route('GET', '/api/sanctions/history')).items[0].kind,
      'warn',
    );
    assert.equal(
      (await route('GET', '/api/sanctions/history')).items[0].warningType,
      'verbal',
    );
    await execute('warn');
    await execute('deduct');
    await execute('ban', { userId: targetId, requestId: requestId() });
    const detailsPath = `/api/sanctions/history?userId=${targetId}&limit=1`;
    const firstDetails = await route('GET', detailsPath);
    assert.equal(firstDetails.items[0].kind, 'deduct');
    assert.equal(firstDetails.items[0].userId, targetId);
    assert.equal(firstDetails.items[0].actorId, actorId);
    const olderDetails = await route(
      'GET',
      `${detailsPath}&before=${firstDetails.nextCursor}`,
    );
    assert.equal(olderDetails.items[0].kind, 'warn');
    assert.equal(olderDetails.items[0].userId, targetId);
    const allDetails = await route(
      'GET',
      `/api/sanctions/history?userId=${targetId}`,
    );
    assert.deepEqual(
      allDetails.items.map((event) => event.kind),
      ['deduct', 'warn', 'warn'],
    );
    await assert.rejects(
      route('GET', '/api/sanctions/history?userId=invalid'),
      {
        code: 'INVALID_CURSOR',
      },
    );
    await assert.rejects(
      route('GET', `/api/sanctions/history?userId=${targetId}`, null, {
        actor: { userId: actorId, roleIds: [] },
        member: members.get(actorId),
        permissions: [],
      }),
      { code: 'FORBIDDEN' },
    );
    await assert.rejects(
      route('GET', '/api/sanctions', null, {
        actor: { userId: actorId, roleIds: [] },
        member: members.get(actorId),
        permissions: [],
      }),
      { code: 'FORBIDDEN' },
    );
    await assert.rejects(
      route('PUT', '/api/settings/gift', {
        version: 1,
        patch: { enabled: true },
        applyExisting: true,
      }),
      { code: 'INVALID_REQUEST' },
    );
    const updated = await route('PUT', '/api/settings/sanctions', {
      version: store.settings(guildId, 'sanctions').version,
      patch: { verbalCheckRoles: [staffRole] },
    });
    assert.deepEqual(updated.value.verbalCheckRoles, [staffRole]);
    assert.deepEqual(
      (await route('GET', '/api/settings/sanctions')).value.verbalCheckRoles,
      [staffRole],
    );
  });

  it('paginates verbal-only members using zero ordinary-count cursors', () => {
    const ids = [
      '500000000000000001',
      '500000000000000002',
      '500000000000000003',
    ];
    for (const id of ids) {
      store.activate(guildId, id, now, 1);
      store.database
        .prepare(
          'INSERT INTO xp_sanction_counts(guild_id,user_id,count,verbal_count,updated_at) VALUES(?,?,0,?,?)',
        )
        .run(guildId, id, 4, now);
    }
    const first = economy.sanctions.list({ limit: 1 });
    assert.equal(first.nextCursor.count, 0);
    const second = economy.sanctions.list({ ...first.nextCursor, limit: 1 });
    const third = economy.sanctions.list({ ...second.nextCursor, limit: 1 });
    assert.deepEqual(
      [first, second, third].map((page) => page.items[0].userId),
      ids,
    );
    assert.equal(third.nextCursor, null);
    assert.ok(
      [first, second, third].every((page) => page.items[0].verbalCount === 4),
    );
  });

  it('registers required warning fields and keeps checks private with self as the default target', async () => {
    const commands = sanctionCommands();
    for (const name of ['경고', '경고차감']) {
      assert.deepEqual(
        commands
          .find((command) => command.name === name)
          .options.map((option) => [option.name, option.required]),
        [
          ['대상', true],
          ['개수', true],
          ['사유', true],
          ['종류', false],
        ],
      );
    }
    await execute('warn', {
      ...input(2),
      userId: actorId,
      warningType: 'verbal',
    });
    await execute('deduct', {
      ...input(1),
      userId: actorId,
      warningType: 'verbal',
    });
    const interaction = {
      id: requestId(),
      guildId,
      user: { id: actorId },
      commandName: '경고확인',
      options: { getUser: () => null },
      async deferReply(value) {
        this.deferred = true;
        this.flags = value.flags;
      },
      async editReply(value) {
        this.response = value;
      },
    };
    await handleSanctionInteraction(
      economy.sanctions,
      interaction,
      { active: true },
      () => false,
    );
    assert.equal(interaction.flags, MessageFlags.Ephemeral);
    assert.equal(interaction.response.content, '');
    const [embed] = interaction.response.embeds;
    assert.equal(embed.title, '경고 확인');
    assert.deepEqual(embed.fields, [
      { name: '대상', value: `<@${actorId}>`, inline: true },
      { name: '현재 경고', value: '0개', inline: true },
    ]);
    assert.ok(!JSON.stringify(embed).includes('구두'));
    assert.ok(embed.description.includes(XP_KO.sanctions.noHistory));
    assert.equal(embed.footer.text, '조회 일시: 2026. 12. 26. 09:00 (KST)');
    assert.equal(economy.sanctions.count(actorId, 'verbal'), 1);
    assert.deepEqual(interaction.response.allowedMentions, { parse: [] });
  });

  it('filters verbal events before the private history limit without deleting dashboard records', async () => {
    await execute('warn', { ...input(2), reason: '보이는 경고 사유' });
    await execute('deduct', { ...input(), reason: '보이는 차감 사유' });
    for (let index = 0; index < 12; index += 1) {
      await execute('warn', {
        ...input(),
        warningType: 'verbal',
        reason: '숨겨진 구두 사유',
      });
    }
    await execute('deduct', {
      ...input(),
      warningType: 'verbal',
      reason: '숨겨진 구두 차감',
    });
    const interaction = {
      ...warningInteraction(),
      commandName: '경고확인',
      options: { getUser: () => ({ id: targetId }) },
    };
    await handleSanctionInteraction(
      economy.sanctions,
      interaction,
      { active: true },
      () => false,
    );
    assert.equal(interaction.flags, MessageFlags.Ephemeral);
    const body = JSON.stringify(interaction.response.embeds);
    assert.ok(body.includes('보이는 경고 사유'));
    assert.ok(body.includes('보이는 차감 사유'));
    assert.ok(!body.includes('구두'));
    assert.ok(!body.includes('숨겨진'));
    const check = await execute('check', { userId: targetId });
    assert.equal(check.count, 1);
    assert.equal(check.items.length, 2);
    assert.ok(check.items.every((event) => event.warningType === 'warn'));
    const dashboard = economy.sanctions.history({ userId: targetId });
    assert.equal(dashboard.items.length, 15);
    assert.equal(
      dashboard.items.filter((event) => event.warningType === 'verbal').length,
      13,
    );
    assert.equal(economy.sanctions.list().items[0].verbalCount, 11);
  });

  it('shows distinct recorded and query times in Korea across midnight in private check embeds', async () => {
    now = Date.UTC(2026, 11, 26, 14, 59);
    await save({ banThreshold: 5 });
    await execute('warn', { ...input(3), reason: '경고 사유' });
    now += 2 * 60_000;
    await execute('deduct', { ...input(), reason: '차감 사유' });
    now += 60_000;
    const interaction = {
      ...warningInteraction(),
      commandName: '경고확인',
      options: { getUser: () => ({ id: targetId }) },
    };
    await handleSanctionInteraction(
      economy.sanctions,
      interaction,
      { active: true },
      () => false,
    );
    const [embed] = interaction.response.embeds;
    assert.equal(interaction.flags, MessageFlags.Ephemeral);
    assert.equal(interaction.response.content, '');
    assert.equal(embed.fields[0].value, `<@${targetId}>`);
    assert.equal(embed.fields[1].value, '2 / 5');
    assert.ok(embed.description.includes('자동 차단 기준 5개'));
    assert.equal(embed.fields[2].name, '경고차감 · 2026. 12. 27. 00:01');
    assert.equal(embed.fields[2].value, '개수: 1\n사유: 차감 사유');
    assert.equal(embed.fields[3].name, '경고 · 2026. 12. 26. 23:59');
    assert.equal(embed.fields[3].value, '개수: 3\n사유: 경고 사유');
    assert.equal(embed.footer.text, '조회 일시: 2026. 12. 27. 00:02 (KST)');
    assert.deepEqual(interaction.response.allowedMentions, { parse: [] });
  });

  it('keeps all ten dated history entries inside Discord embed limits with long escaped reasons', async () => {
    for (let index = 0; index < 10; index += 1) {
      await execute('warn', { ...input(), reason: '*'.repeat(500) });
      now += 60_000;
    }
    const interaction = {
      ...warningInteraction(),
      commandName: '경고확인',
      options: { getUser: () => ({ id: targetId }) },
    };
    await handleSanctionInteraction(
      economy.sanctions,
      interaction,
      { active: true },
      () => false,
    );
    const [embed] = interaction.response.embeds;
    assert.equal(embed.fields.length, 12);
    assert.ok(
      embed.fields.every(
        (field) => field.name.length <= 256 && field.value.length <= 1024,
      ),
    );
    const length =
      embed.title.length +
      embed.description.length +
      embed.footer.text.length +
      embed.fields.reduce(
        (sum, field) => sum + field.name.length + field.value.length,
        0,
      );
    assert.ok(length <= 6000);
    assert.ok(
      embed.fields
        .slice(2)
        .every((field) => field.name.includes('2026. 12. 26.')),
    );
  });

  it('routes omitted types to ordinary warnings and explicit verbal types to public typed embeds', async () => {
    for (const warningType of [null, 'verbal']) {
      const interaction = warningInteraction(warningType);
      await handleSanctionInteraction(
        economy.sanctions,
        interaction,
        { active: true },
        () => false,
      );
      assert.equal(interaction.flags, undefined);
      assert.equal(interaction.response.content, '');
      const [embed] = interaction.response.embeds;
      assert.equal(
        embed.title,
        warningType === 'verbal'
          ? '✅ 구두경고를 지급했어요'
          : '✅ 경고를 지급했어요',
      );
      assert.equal(embed.color, 0x43b581);
      assert.deepEqual(embed.fields, [
        { name: '대상', value: `<@${targetId}>`, inline: true },
        {
          name: warningType === 'verbal' ? '현재 구두경고' : '현재 경고',
          value: '2 (+2)',
          inline: true,
        },
        { name: '사유', value: '테스트 사유', inline: false },
      ]);
      assert.equal(
        embed.footer.text,
        warningType === 'verbal'
          ? '구두경고는 자동 차단 기준에 포함되지 않아요.'
          : '자동 차단 꺼짐',
      );
      assert.deepEqual(interaction.response.allowedMentions, { parse: [] });
    }
    const check = await execute('check', { userId: targetId });
    assert.equal(check.count, 2);
    assert.ok(check.items.every((event) => event.warningType === 'warn'));
  });

  it('embeds the configured threshold, full reason and explicit automatic-ban failures', async () => {
    await save({ banThreshold: 2 });
    const reason = 'a'.repeat(496) + '*사유*';
    const first = warningInteraction(null, 1, reason);
    await handleSanctionInteraction(
      economy.sanctions,
      first,
      { active: true },
      () => false,
    );
    assert.equal(first.response.embeds[0].fields[1].value, '1 / 2 (+1)');
    assert.equal(
      first.response.embeds[0].fields[2].value,
      'a'.repeat(496) + '\\*사유\\*',
    );
    assert.equal(first.response.embeds[0].footer, undefined);
    economy.discord.sanction = async () => {
      throw new XpError('SANCTION_BOT_PERMISSION');
    };
    const second = warningInteraction(null, 1);
    await handleSanctionInteraction(
      economy.sanctions,
      second,
      { active: true },
      () => false,
    );
    const [embed] = second.response.embeds;
    assert.equal(embed.fields[1].value, '2 / 2 (+1)');
    assert.ok(embed.fields.at(-1).value.includes('실패'));
    assert.ok(
      embed.fields.at(-1).value.includes(XP_KO.errors.SANCTION_BOT_PERMISSION),
    );
    assert.equal(economy.sanctions.count(targetId), 2);
    const verbal = warningInteraction('verbal', 1);
    await handleSanctionInteraction(
      economy.sanctions,
      verbal,
      { active: true },
      () => false,
    );
    assert.equal(verbal.response.embeds[0].fields[1].value, '1 (+1)');
    assert.equal(verbal.response.embeds[0].fields.length, 3);
    const check = {
      ...warningInteraction(),
      commandName: '경고확인',
      options: { getUser: () => ({ id: targetId }) },
    };
    await handleSanctionInteraction(
      economy.sanctions,
      check,
      { active: true },
      () => false,
    );
    const body = JSON.stringify(check.response.embeds);
    assert.ok(body.includes('실패'));
    assert.ok(!body.includes('기록됨'));
  });

  it('clears any embed when a warning response fails without hiding the recorded warning', async () => {
    for (const type of ['warn', 'verbal']) {
      const interaction = warningInteraction(type);
      let attempts = 0;
      interaction.editReply = async function (value) {
        if (++attempts === 1) throw new Error('Simulated response failure');
        this.response = value;
      };
      await handleSanctionInteraction(
        economy.sanctions,
        interaction,
        { active: true },
        () => false,
      );
      assert.deepEqual(interaction.response.embeds, []);
      assert.ok(
        interaction.response.content.includes(
          XP_KO.sanctions.grantDisplayFailed[type],
        ),
      );
      assert.ok(
        interaction.response.content.includes(XP_KO.errors.SANCTION_FAILED),
      );
      assert.equal(
        interaction.response.content.includes('/경고확인'),
        type === 'warn',
      );
    }
    assert.equal(economy.sanctions.count(targetId), 2);
    assert.equal(economy.sanctions.count(targetId, 'verbal'), 2);
  });
});
