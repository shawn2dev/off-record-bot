import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { beforeEach, afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { MessageFlags, MessageFlagsBitField, ModalBuilder } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XpError } from '../src/xp-errors.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { archiveXpHistory, HISTORY_RETENTION_MS } from '../src/xp-history.js';
import {
  PERSONAL_ROLE_ACCESS_ID,
  SHARED_ROLE_UPPER_ID,
  SHARED_ROLE_LOWER_ID,
  PERSONAL_ROLE_COOLDOWN_MS,
  PERSONAL_ROLE_CHANNEL_ADMIN_ROLE_ID,
  XpPersonalRoles,
  validPersonalRoleSettings,
  validPersonalRoleWelcome,
  sharedRoleRange,
} from '../src/xp-personal-roles.js';
import {
  handlePersonalRoleInteraction,
  personalRoleIcon,
  personalRoleModal,
} from '../src/xp-personal-roles-ui.js';

const guildId = '111111111111111111';
const alice = '222222222222222222';
const bob = '333333333333333333';
const personal = '444444444444444444';
const shared = '555555555555555555';
const above = '666666666666666666';
const bot = '777777777777777777';
const channel = '888888888888888888';
const configuration = () => ({
  owners: [
    {
      userId: alice,
      personalRoleId: personal,
      sharedRoleId: shared,
      maxRecipients: 2,
    },
  ],
  channelIds: [],
  promotionCostXp: 25000,
});
const safe = (id, position) => ({
  id,
  position,
  name: id,
  color: 0,
  permissionBits: '0',
  manageable: true,
  managed: false,
  iconAvailable: true,
  gradientAvailable: true,
});
const rejected = (operation, message) => assert.rejects(operation, { message });

describe('Personal and shared role management', () => {
  let store, economy, roles, members, discord, now, sequence, calls;
  const request = () =>
    String(((BigInt(now) - 1420070400000n) << 22n) + BigInt(++sequence));
  const save = (patch) =>
    economy.execute('settings.update', XP_OWNER_ID, {
      section: 'personalroles',
      version: store.settings(guildId, 'personalroles').version,
      patch,
    });
  const authorize = () => economy.personalRoles.authorize(alice, channel);
  const balance = () => store.member(guildId, alice).xp_milli;
  const configureLogs = (patch) =>
    economy.execute('settings.update', XP_OWNER_ID, {
      section: 'logs',
      version: store.settings(guildId, 'logs').version,
      patch,
    });
  const logRecords = () =>
    store.database.prepare('SELECT * FROM xp_log_deliveries ORDER BY id').all();
  const interaction = (customId, extra = {}) => ({
    id: request(),
    guildId,
    channelId: channel,
    user: { id: alice },
    member: { roles: [] },
    channel: {},
    commandName: XP_KO.personalRoles.command,
    customId,
    isChatInputCommand: () => !customId,
    isButton: () => Boolean(customId),
    async deferReply(value = {}) {
      this.deferred = true;
      this.deferValue = value;
    },
    async deferUpdate() {
      this.deferred = true;
      this.updated = true;
    },
    async editReply(value) {
      this.response = value;
    },
    async followUp(value) {
      this.response = value;
    },
    async deleteReply() {
      this.deletedReply = true;
    },
    async reply(value) {
      this.replied = true;
      this.response = value;
    },
    async showModal(value) {
      this.modal = value;
    },
    ...extra,
  });
  const messageInteraction = (customId, message, extra = {}) => {
    message.flags ??= new MessageFlagsBitField(MessageFlags.Ephemeral);
    return interaction(customId, {
      message,
      async deferReply() {
        assert.fail('Private panels must be updated without new replies');
      },
      async editReply(value) {
        this.response = value;
        Object.assign(message, value);
      },
      ...extra,
    });
  };
  beforeEach(async () => {
    now = Date.UTC(2026, 11, 23);
    sequence = 0;
    store = new XpStore(':memory:');
    members = new Map(
      [XP_OWNER_ID, alice, bob, bot].map((userId, index) => [
        userId,
        {
          userId,
          roleIds: [],
          bot: userId === bot,
          joinedAt: 1,
          displayName: userId,
          username: `member.${index}`,
          manageable: true,
        },
      ]),
    );
    for (const userId of members.keys())
      store.activate(guildId, userId, now, 1);
    roles = [
      safe(SHARED_ROLE_UPPER_ID, 20),
      safe(above, 19),
      safe(shared, 18),
      safe(SHARED_ROLE_LOWER_ID, 10),
      safe(personal, 5),
    ];
    calls = [];
    discord = {
      async member(userId) {
        return structuredClone(members.get(userId) ?? null);
      },
      async roles() {
        return structuredClone(roles);
      },
      personalRoleAppearance(roleId) {
        const role = roles.find((item) => item.id === roleId);
        return {
          name: role.name,
          primaryColor: role.colors?.primaryColor ?? role.color,
          secondaryColor: role.colors?.secondaryColor ?? null,
        };
      },
      async channels() {
        return [{ id: channel, sendable: true }];
      },
      async logChannel(channelId) {
        assert.equal(channelId, channel);
      },
      async personalRoleMembers(roleId) {
        return [...members.values()].filter((member) =>
          member.roleIds.includes(roleId),
        );
      },
      async createSharedPersonalRole(name, expected) {
        expected.guard();
        const roleId = '999999999999999991';
        calls.push(['create', name]);
        roles.forEach((role) => {
          if (role.position >= 1) role.position += 1;
        });
        roles.push({ ...safe(roleId, 1), name });
        expected.onCreated(roleId);
        return roleId;
      },
      async positionCreatedPersonalRole(roleId, expected) {
        expected.guard();
        const role = roles.find((item) => item.id === roleId);
        const lower = roles.find((item) => item.id === SHARED_ROLE_LOWER_ID);
        const position =
          lower.position + (role.position >= lower.position ? 1 : 0);
        const before = role.position;
        roles.forEach((item) => {
          if (item.id === roleId) return;
          if (
            before < position &&
            item.position > before &&
            item.position <= position
          )
            item.position -= 1;
          if (
            before > position &&
            item.position >= position &&
            item.position < before
          )
            item.position += 1;
        });
        role.position = position;
        calls.push(['position', roleId]);
        return structuredClone(roles);
      },
      async deleteCreatedPersonalRole(roleId, expected) {
        expected.guard();
        calls.push(['delete', roleId]);
        roles = roles.filter((role) => role.id !== roleId);
      },
      async addRole(userId, roleId, expected) {
        expected.guard();
        calls.push(['give', userId, roleId]);
        members.get(userId).roleIds.push(roleId);
      },
      async removeRole(userId, roleId, expected) {
        expected.guard();
        calls.push(['remove', userId, roleId]);
        members.get(userId).roleIds = members
          .get(userId)
          .roleIds.filter((id) => id !== roleId);
      },
      async editPersonalRole(roleId, patch, expected) {
        expected.guard();
        calls.push(['edit', roleId, patch]);
        Object.assign(
          roles.find((role) => role.id === roleId),
          patch,
        );
      },
      async promotePersonalRole(roleId, aboveId, expected) {
        expected.guard(roles);
        calls.push(['promote', roleId, aboveId]);
        const role = roles.find((item) => item.id === roleId);
        const neighbor = roles.find((item) => item.id === aboveId);
        [role.position, neighbor.position] = [neighbor.position, role.position];
      },
    };
    economy = new XpEconomy(store, { guildId, discord, clock: () => now });
    store.transaction(() =>
      store.applyXp(guildId, alice, 100000000, {
        kind: 'adjust',
        key: 'seed',
        timestamp: now,
      }),
    );
    await save(configuration());
    sinon.stub(console, 'warn');
  });
  afterEach(async () => {
    sinon.restore();
    await economy.close();
    store.close();
  });

  it('logs configured management changes without image data, no-op grants or historical replay', async () => {
    const service = economy.personalRoles;
    await service.edit(await authorize(), personal, { name: '기존 이름' });
    assert.deepEqual(logRecords(), []);
    await configureLogs({ personalRoleManage: channel });
    await service.edit(await authorize(), personal, {
      name: '변경 이름',
      colors: {
        primary_color: 0x123456,
        secondary_color: 0xabcdef,
        tertiary_color: null,
      },
      icon: 'data:image/png;base64,AAAA',
    });
    const row = logRecords()[0];
    assert.equal(row.kind, 'personalRoleManage');
    assert.equal(row.channel_id, channel);
    for (const text of [
      `<@${alice}>`,
      `<@&${personal}>`,
      '기존 이름',
      '변경 이름',
      '#123456 / #ABCDEF',
      '이름, 색상, 아이콘',
    ])
      assert.ok(row.payload_json.includes(text), text);
    assert.ok(!row.payload_json.includes('data:image'));
    assert.deepEqual(JSON.parse(row.payload_json).allowed_mentions, {
      parse: [],
      replied_user: false,
    });
    await service.share(await authorize(), bob, false);
    await service.share(await authorize(), bob, false);
    await service.share(await authorize(), bob, true);
    assert.equal(logRecords().length, 3);
    assert.ok(logRecords()[1].payload_json.includes(`<@${bob}>`));
    assert.ok(logRecords()[2].payload_json.includes('나눔역 회수'));
    await assert.rejects(
      service.edit(await authorize(), personal, { name: '' }),
    );
    assert.equal(logRecords().length, 3);
  });

  it('logs all shop products once and keeps them separate from management logs', async () => {
    const service = economy.personalRoles;
    await configureLogs({
      personalRolePurchase: channel,
      personalRoleManage: channel,
    });
    await save({
      shop: {
        ...service.settings().value.shop,
        quotaCostXp: 7,
        channelCostXp: 11,
        channelMinRecipients: 2,
        creationCostXp: 13,
      },
    });
    const key = request();
    const context = await authorize();
    await service.purchase(context, key, 'quota', 7);
    await service.purchase(context, key, 'quota', 7);
    await service.purchase(await authorize(), request(), 'channel', 11);
    await service.promote(await authorize(), request(), 25000);
    await save({
      owners: [
        {
          ...service.registration(alice),
          sharedRoleId: null,
        },
      ],
    });
    await service.purchase(await authorize(), request(), 'creation', 13);
    const rows = logRecords();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.kind === 'personalRolePurchase'));
    for (const [index, product] of [
      '나눔 인원 한도 추가',
      '전용 채널 개설',
      '나눔역 순서 상승',
      '나눔역 개설',
    ].entries()) {
      assert.ok(rows[index].payload_json.includes(product));
      assert.ok(rows[index].payload_json.includes(`<@${alice}>`));
      assert.ok(rows[index].payload_json.includes('갠역 상점 구매 완료'));
    }
  });

  it('records enabled and disabled welcome settings without exposing message contents', async () => {
    const service = economy.personalRoles;
    await save({
      owners: [
        {
          ...service.registration(alice),
          hasDedicatedChannel: true,
          dedicatedChannelId: channel,
        },
      ],
    });
    await configureLogs({ personalRoleManage: channel });
    service.setWelcome(await authorize(), '테스트 환영 내용');
    service.setWelcome(await authorize(), '');
    const rows = logRecords();
    assert.equal(rows.length, 2);
    assert.ok(rows[0].payload_json.includes(`<#${channel}>`));
    assert.ok(rows[0].payload_json.includes('환영메시지 설정'));
    assert.ok(!rows[0].payload_json.includes('테스트 환영 내용'));
    assert.ok(rows[1].payload_json.includes('사용 안 함'));
  });

  it('waits for both deliveries before releasing a failed worker', async () => {
    const service = economy.personalRoles;
    service.hasNotices = true;
    service.hasWelcomes = true;
    let release,
      settled = false;
    service.deliverNotice = async () => {
      throw new XpError('UNAVAILABLE');
    };
    service.deliverWelcome = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const tick = service.tick().catch((error) => {
      assert.equal(error.code, 'UNAVAILABLE');
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(settled, false);
    assert.notEqual(service.noticeRunning, null);
    release();
    await tick;
    assert.equal(settled, true);
    assert.equal(service.noticeRunning, null);
  });

  it('queues all observed additions once, throttles bursts and cancels removed grants', async () => {
    const service = economy.personalRoles;
    await save({
      owners: [
        {
          ...service.registration(alice),
          hasDedicatedChannel: true,
          dedicatedChannelId: channel,
          welcomeMessage: '{유저}님 {채널}에 어서오세요! {역할}',
        },
      ],
    });
    const sent = [];
    discord.personalRoleWelcome = async (...args) => {
      assert.equal(args[5](), true);
      assert.equal(args[2], shared);
      assert.ok(args[3].includes('{역할}'));
      sent.push(args);
      return { id: channel };
    };
    store.observeMemberRoles(guildId, bob, [], now);
    store.observeMemberRoles(guildId, alice, [], now);
    store.observeMemberRoles(guildId, bob, [shared], now);
    store.observeMemberRoles(guildId, bob, [shared], now);
    store.observeMemberRoles(guildId, alice, [shared], now);
    assert.equal(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_personal_role_welcomes WHERE state='pending'",
        )
        .get().n,
      2,
    );
    await service.tick();
    await service.tick();
    assert.equal(sent.length, 1);
    now += 999;
    await service.tick();
    assert.equal(sent.length, 1);
    now += 1;
    await service.tick();
    assert.equal(sent.length, 2);
    assert.equal(new Set(sent.map((args) => args[4])).size, 2);
    assert.ok(sent.every((args) => args[4].length === 25));
    store.observeMemberRoles(guildId, bob, [], now);
    store.observeMemberRoles(guildId, bob, [shared], now);
    store.observeMemberRoles(guildId, bob, [], now);
    now += 1000;
    await service.tick();
    assert.equal(sent.length, 2);
    store.observeMemberRoles(guildId, bob, [shared], now);
    now += 1000;
    await service.tick();
    assert.equal(sent.length, 3);
  });

  it('does not welcome bootstrap roles or disabled owners and preserves retries across restart', async () => {
    let service = economy.personalRoles;
    const owner = {
      ...service.registration(alice),
      dedicatedChannelId: channel,
      welcomeMessage: '{유저} {채널}',
    };
    await save({ owners: [owner] });
    store.observeMemberRoles(guildId, bob, [], now);
    store.observeMemberRoles(guildId, bob, [shared], now);
    assert.equal(service.pendingWelcomes(), false);
    await save({ owners: [{ ...owner, hasDedicatedChannel: true }] });
    store.forgetMemberRoles(guildId, bob);
    store.observeMemberRoles(guildId, bob, [shared], now);
    assert.equal(service.pendingWelcomes(), false);
    store.observeMemberRoles(guildId, bob, [], now);
    store.observeMemberRoles(guildId, bob, [shared], now);
    const nonces = [];
    discord.personalRoleWelcome = async (...args) => {
      nonces.push(args[4]);
      if (nonces.length < 3) throw new XpError('UNAVAILABLE');
      return { id: channel };
    };
    await service.tick();
    let pending = store.database
      .prepare('SELECT * FROM xp_personal_role_welcomes')
      .get();
    assert.equal(pending.attempts, 1);
    assert.equal(pending.available_at, now + 5000);
    service = new XpPersonalRoles(economy);
    now += 4999;
    await service.tick();
    assert.equal(nonces.length, 1);
    now += 1;
    await service.tick();
    pending = store.database
      .prepare('SELECT * FROM xp_personal_role_welcomes')
      .get();
    assert.equal(pending.available_at, now + 10000);
    now += 10000;
    await service.tick();
    assert.equal(
      store.database
        .prepare('SELECT state FROM xp_personal_role_welcomes')
        .get().state,
      'sent',
    );
    assert.equal(new Set(nonces).size, 1);
  });

  it('opens owner-only welcome modals, saves in place, clears messages and preserves old-client fields', async () => {
    const service = economy.personalRoles;
    const message = {};
    let click = messageInteraction(
      `xppr:welcome:${alice}:${personal}`,
      message,
    );
    await handlePersonalRoleInteraction(
      service,
      click,
      { active: true },
      () => false,
    );
    assert.equal(click.modal, undefined);
    assert.ok(click.response.flags);
    await save({
      owners: [
        {
          ...service.registration(alice),
          hasDedicatedChannel: true,
          dedicatedChannelId: channel,
          welcomeMessage: '기존 {유저}',
        },
      ],
    });
    const base = interaction();
    await handlePersonalRoleInteraction(
      service,
      base,
      { active: true },
      () => false,
    );
    assert.ok(
      base.response.components.some((row) =>
        row.components.some(
          (component) => component.label === '입장 환영 메시지',
        ),
      ),
    );
    click = messageInteraction(`xppr:welcome:${alice}:${personal}`, message);
    await handlePersonalRoleInteraction(
      service,
      click,
      { active: true },
      () => false,
    );
    assert.equal(
      click.modal.components[0].component.placeholder,
      '{유저}님 {채널}에 어서오세요!',
    );
    assert.equal(click.modal.components[0].component.value, '기존 {유저}');
    assert.equal(click.modal.components[0].component.style, 2);
    assert.ok(click.modal.components[0].description.includes('{유저}'));
    assert.ok(click.modal.components[0].description.includes('{채널}'));
    assert.ok(click.modal.components[0].description.includes('{역할}'));
    assert.ok(click.modal.components[0].description.length <= 100);
    assert.doesNotThrow(() => new ModalBuilder(click.modal).toJSON());
    for (const value of ['새로운 {유저} {채널}', '']) {
      const submit = messageInteraction(click.modal.custom_id, message, {
        isButton: () => false,
        fields: { getTextInputValue: () => value },
      });
      await handlePersonalRoleInteraction(
        service,
        submit,
        { active: true },
        () => false,
      );
      assert.equal(submit.updated, true);
      assert.equal(service.registration(alice).welcomeMessage, value);
      assert.ok(submit.response.embeds.length);
    }
    const stranger = messageInteraction(
      `xppr:welcome:${alice}:${personal}`,
      message,
      { user: { id: bob } },
    );
    await handlePersonalRoleInteraction(
      service,
      stranger,
      { active: true },
      () => false,
    );
    assert.equal(stranger.modal, undefined);
    assert.ok(stranger.response.flags);
    service.setWelcome(await authorize(), '보존할 메시지');
    const oldOwner = { ...service.registration(alice) };
    delete oldOwner.welcomeMessage;
    delete oldOwner.dedicatedChannelId;
    await save({ owners: [oldOwner] });
    assert.equal(service.registration(alice).welcomeMessage, '보존할 메시지');
    assert.equal(service.registration(alice).dedicatedChannelId, channel);
    assert.equal(validPersonalRoleWelcome('x'.repeat(1800) + '{채널}'), true);
    assert.equal(validPersonalRoleWelcome('x'.repeat(1801) + '{채널}'), false);
    assert.equal(validPersonalRoleWelcome('x'.repeat(1976) + '{역할}'), true);
    assert.equal(validPersonalRoleWelcome('x'.repeat(1977) + '{역할}'), false);
    assert.throws(
      () =>
        service.setWelcome(
          { owner: service.registration(alice) },
          'x'.repeat(2001),
        ),
      { code: 'PERSONAL_ROLE_WELCOME_INVALID' },
    );
  });

  it('migrates schema 34 without changing existing rows and retains pending welcome history', async () => {
    store.database.exec(
      'DROP TABLE xp_personal_role_welcomes; PRAGMA user_version=34;',
    );
    const tables = store.database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all();
    const rows = tables.map(({ name }) =>
      store.database.prepare(`SELECT * FROM "${name}"`).all(),
    );
    migrateXpDatabase(store.database);
    tables.forEach(({ name }, index) =>
      assert.deepEqual(
        store.database.prepare(`SELECT * FROM "${name}"`).all(),
        rows[index],
        name,
      ),
    );
    assert.equal(
      store.database.prepare('PRAGMA user_version').get().user_version,
      37,
    );
    const service = economy.personalRoles;
    await save({
      owners: [
        {
          ...service.registration(alice),
          hasDedicatedChannel: true,
          dedicatedChannelId: channel,
          welcomeMessage: '{유저}',
        },
      ],
    });
    store.observeMemberRoles(guildId, bob, [], now);
    store.observeMemberRoles(guildId, bob, [shared], now);
    const first = store.database
      .prepare('SELECT request_id FROM xp_personal_role_welcomes')
      .get().request_id;
    store.observeMemberRoles(guildId, bob, [], now);
    store.observeMemberRoles(guildId, bob, [shared], now);
    now += HISTORY_RETENTION_MS + 1000;
    archiveXpHistory(store.database, now);
    assert.equal(
      store.database
        .prepare('SELECT 1 FROM xp_personal_role_welcomes WHERE request_id=?')
        .get(first),
      undefined,
    );
    assert.equal(service.pendingWelcomes(), true);
  });

  it('enforces the exact default and configured quota purchase cap without reducing existing owner limits', async () => {
    const service = economy.personalRoles;
    assert.equal(service.settings().value.shop.quotaMaxRecipients, 15);
    store.transaction(() =>
      store.applyXp(guildId, alice, 300000000, {
        kind: 'adjust',
        key: 'cap-funds',
        timestamp: now,
      }),
    );
    await save({
      owners: [{ ...service.registration(alice), maxRecipients: 14 }],
    });
    const initial = balance();
    const first = await service.purchase(
      await authorize(),
      request(),
      'quota',
      100000,
    );
    assert.equal(first.maxRecipients, 15);
    await rejected(
      service.purchase(await authorize(), request(), 'quota', 100000),
      'PERSONAL_ROLE_MAXIMUM',
    );
    assert.equal(balance(), initial - 100000000);
    const shop = interaction(`xppr:shop:${alice}:${personal}`, {
      values: ['quota'],
    });
    await handlePersonalRoleInteraction(
      service,
      shop,
      { active: true },
      () => false,
    );
    assert.equal(shop.response.components[1].components[0].disabled, true);
    assert.match(shop.response.embeds[0].fields[1].value, /최대 15명/);
    await save({
      shop: { ...service.settings().value.shop, quotaMaxRecipients: 16 },
    });
    assert.equal(service.registration(alice).maxRecipients, 15);
    const second = await service.purchase(
      await authorize(),
      request(),
      'quota',
      100000,
    );
    assert.equal(second.maxRecipients, 16);
    assert.equal(balance(), initial - 200000000);
    await save({
      shop: { ...service.settings().value.shop, quotaMaxRecipients: 1 },
    });
    assert.equal(service.registration(alice).maxRecipients, 16);
    await rejected(
      service.purchase(await authorize(), request(), 'quota', 100000),
      'PERSONAL_ROLE_MAXIMUM',
    );
    assert.equal(balance(), initial - 200000000);
  });

  it('normalizes legacy shop settings on reads and preserves configured limits on old-client saves', async () => {
    const service = economy.personalRoles;
    const value = service.settings().value;
    delete value.shop.quotaMaxRecipients;
    delete value.shop.channelMinRecipients;
    const raw = JSON.stringify(value);
    store.database
      .prepare(
        "UPDATE xp_settings SET value_json=? WHERE guild_id=? AND section='personalroles'",
      )
      .run(raw, guildId);
    assert.equal(service.settings().value.shop.quotaMaxRecipients, 15);
    assert.equal(service.settings().value.shop.channelMinRecipients, 5);
    assert.equal(
      store.database
        .prepare(
          "SELECT value_json FROM xp_settings WHERE guild_id=? AND section='personalroles'",
        )
        .get(guildId).value_json,
      raw,
    );
    await save({
      shop: { ...value.shop, quotaMaxRecipients: 20, channelMinRecipients: 7 },
    });
    await save({ shop: { ...value.shop, quotaCostXp: 7 } });
    assert.equal(service.settings().value.shop.quotaMaxRecipients, 20);
    assert.equal(service.settings().value.shop.channelMinRecipients, 7);
    assert.equal(service.settings().value.shop.quotaCostXp, 7);
    for (const key of ['quotaMaxRecipients', 'channelMinRecipients'])
      for (const invalid of [0, 1001, 1.5, null]) {
        const next = {
          ...service.settings().value,
          shop: { ...service.settings().value.shop, [key]: invalid },
        };
        assert.equal(validPersonalRoleSettings(next), false);
        await rejected(save({ shop: next.shop }), 'INVALID_SETTINGS');
      }
  });

  it('enforces the default and configured channel quota minimum before charging and shows the exact condition in both shop embeds', async () => {
    const service = economy.personalRoles;
    store.transaction(() =>
      store.applyXp(guildId, alice, 1000000000, {
        kind: 'adjust',
        key: 'minimum-funds',
        timestamp: now,
      }),
    );
    const initial = balance();
    const handle = (value) =>
      handlePersonalRoleInteraction(
        service,
        value,
        { active: true },
        () => false,
      );
    for (const [quota, minimum] of [
      [4, 5],
      [5, 6],
    ]) {
      await save({
        owners: [{ ...service.registration(alice), maxRecipients: quota }],
        ...(minimum === 6
          ? {
              shop: {
                ...service.settings().value.shop,
                channelMinRecipients: minimum,
              },
            }
          : {}),
      });
      await rejected(
        service.purchase(await authorize(), request(), 'channel', 500000),
        'PERSONAL_ROLE_CHANNEL_MINIMUM',
      );
      const shop = interaction(`xppr:shop:${alice}:${personal}`, {
        values: ['channel'],
      });
      await handle(shop);
      assert.equal(shop.response.components[1].components[0].disabled, true);
      assert.match(
        shop.response.embeds[0].fields[2].value,
        new RegExp(`${minimum}명 이상`),
      );
      const confirmation = interaction(`xppr:buy-channel:${alice}:${personal}`);
      await handle(confirmation);
      assert.match(
        confirmation.response.embeds[0].description,
        new RegExp(`${minimum}명 이상`),
      );
      assert.equal(balance(), initial);
      assert.equal(service.registration(alice).hasDedicatedChannel, false);
    }
    assert.equal(
      store.database
        .prepare('SELECT count(*) AS n FROM xp_personal_role_notices')
        .get().n,
      0,
    );
    await save({
      shop: { ...service.settings().value.shop, channelMinRecipients: 5 },
    });
    const shop = interaction(`xppr:shop:${alice}:${personal}`, {
      values: ['channel'],
    });
    await handle(shop);
    assert.equal(shop.response.components[1].components[0].disabled, false);
    const key = request();
    const result = await service.purchase(
      await authorize(),
      key,
      'channel',
      500000,
    );
    assert.equal(result.hasDedicatedChannel, true);
    assert.equal(balance(), initial - 500000000);
    await save({
      shop: { ...service.settings().value.shop, channelMinRecipients: 8 },
    });
    assert.equal(service.registration(alice).hasDedicatedChannel, true);
    assert.equal(service.registration(alice).maxRecipients, 5);
    assert.deepEqual(
      await service.purchase(await authorize(), key, 'channel', 500000),
      result,
    );
    assert.equal(balance(), initial - 500000000);
  });

  it('privately explains all other-user management controls before authorization, acknowledgment or mutation', async () => {
    const service = economy.personalRoles;
    const authorizeSpy = sinon.spy(service, 'authorize');
    const initial = balance();
    for (const action of [
      'shop',
      'buy-quota',
      'buy-channel',
      'promote',
      'confirm-quota',
      'confirm-channel',
      'confirm',
      'cancel',
      'panel',
      'choose',
      'name',
      'color',
      'icon',
      'give',
      'remove',
      'give-submit',
      'remove-submit',
      'give-confirm',
      'remove-confirm',
      'ranking',
      'name-submit',
      'color-submit',
      'icon-submit',
    ]) {
      const message = {
        id: request(),
        embeds: [{ title: XP_KO.personalRoles.title }],
      };
      const original = structuredClone(message);
      const other = interaction(
        `xppr:${action}:${alice}:${personal}:100000:${request()}`,
        {
          user: { id: bob },
          message,
        },
      );
      await handlePersonalRoleInteraction(
        service,
        other,
        { active: true },
        () => false,
      );
      assert.equal(
        other.response.content,
        XP_KO.errors[
          [
            'shop',
            'buy-quota',
            'buy-channel',
            'promote',
            'confirm-quota',
            'confirm-channel',
            'confirm',
            'cancel',
          ].includes(action)
            ? 'PERSONAL_ROLE_OTHER_SHOP'
            : 'PERSONAL_ROLE_OTHER_CONTROL'
        ],
      );
      assert.equal(other.response.flags, 64);
      assert.equal(other.deferred, undefined);
      assert.equal(other.updated, undefined);
      assert.equal(other.modal, undefined);
      assert.deepEqual(message, original);
      assert.deepEqual(other.response.allowedMentions, { parse: [] });
    }
    assert.equal(authorizeSpy.callCount, 0);
    assert.equal(balance(), initial);
    assert.equal(service.registration(alice).maxRecipients, 2);
    assert.equal(
      store.database
        .prepare(
          "SELECT count(*) AS n FROM xp_requests WHERE action='personalroles.purchase'",
        )
        .get().n,
      0,
    );
  });

  for (const product of ['quota', 'channel']) {
    it(`updates the original shop through ${product} selection, confirmation and repeat clicks`, async () => {
      if (product === 'channel') {
        await save({
          owners: [
            { ...economy.personalRoles.registration(alice), maxRecipients: 5 },
          ],
        });
        store.transaction(() =>
          store.applyXp(guildId, alice, 500000000, {
            kind: 'adjust',
            key: 'shop-funds',
            timestamp: now,
          }),
        );
      }
      const initial = balance();
      const message = {
        id: request(),
        embeds: [{ title: XP_KO.personalRoles.shop }],
      };
      const messageId = message.id;
      const handle = (value) =>
        handlePersonalRoleInteraction(
          economy.personalRoles,
          value,
          { active: true },
          () => false,
        );
      const select = messageInteraction(
        `xppr:shop:${alice}:${personal}`,
        message,
        {
          isButton: () => false,
          isStringSelectMenu: () => true,
          values: [product],
        },
      );
      await handle(select);
      const buy = messageInteraction(
        message.components[1].components[0].custom_id,
        message,
      );
      await handle(buy);
      const customId = message.components[0].components[0].custom_id;
      assert.ok(customId.endsWith(`:${buy.id}`));
      const confirm = messageInteraction(customId, message);
      await handle(confirm);
      const repeat = messageInteraction(customId, message);
      await handle(repeat);
      for (const value of [select, buy, confirm, repeat]) {
        assert.equal(value.updated, true);
        assert.equal(value.replied, undefined);
        assert.equal(value.message, message);
        assert.equal(value.response.embeds[0].title, XP_KO.personalRoles.shop);
      }
      assert.equal(message.id, messageId);
      assert.deepEqual(repeat.response, confirm.response);
      assert.equal(
        balance(),
        initial - (product === 'quota' ? 100000000 : 500000000),
      );
      assert.equal(
        economy.personalRoles.registration(alice).maxRecipients,
        product === 'quota' ? 3 : 5,
      );
      assert.equal(
        economy.personalRoles.registration(alice).hasDedicatedChannel,
        product === 'channel',
      );
      const back = messageInteraction(
        message.components.at(-1).components[0].custom_id,
        message,
      );
      await handle(back);
      assert.equal(back.updated, true);
      assert.equal(message.embeds[0].title, XP_KO.personalRoles.title);
      assert.equal(message.id, messageId);
    });
  }

  it('keeps promotion confirmation, cancellation and results in the original shop embed', async () => {
    const handle = (value) =>
      handlePersonalRoleInteraction(
        economy.personalRoles,
        value,
        { active: true },
        () => false,
      );
    for (const action of ['cancel', 'confirm']) {
      const message = {
        id: request(),
        embeds: [{ title: XP_KO.personalRoles.shop }],
      };
      const messageId = message.id;
      const select = messageInteraction(
        `xppr:shop:${alice}:${personal}`,
        message,
        {
          isButton: () => false,
          isStringSelectMenu: () => true,
          values: ['promotion'],
        },
      );
      await handle(select);
      const buy = messageInteraction(
        message.components[1].components[0].custom_id,
        message,
      );
      await handle(buy);
      const finish = messageInteraction(
        message.components[0].components[action === 'confirm' ? 0 : 1]
          .custom_id,
        message,
      );
      await handle(finish);
      for (const value of [select, buy, finish]) {
        assert.equal(value.updated, true);
        assert.equal(value.replied, undefined);
        if (value !== select) assert.equal(value.response.content, '');
        assert.equal(value.response.embeds[0].title, XP_KO.personalRoles.shop);
      }
      assert.equal(message.id, messageId);
      assert.equal(balance(), action === 'cancel' ? 100000000 : 75000000);
    }
    assert.equal(calls.filter(([action]) => action === 'promote').length, 1);
  });

  it('updates role selection, recipient selectors and ranking within the same management message', async () => {
    const message = {
      id: request(),
      embeds: [{ title: XP_KO.personalRoles.title }],
    };
    const messageId = message.id;
    const handle = async (action, extra = {}) => {
      const value = messageInteraction(
        `xppr:${action}:${alice}:${shared}`,
        message,
        extra,
      );
      await handlePersonalRoleInteraction(
        economy.personalRoles,
        value,
        { active: true },
        () => false,
      );
      assert.equal(value.updated, true);
      assert.equal(value.replied, undefined);
      assert.equal(message.id, messageId);
      if (action !== 'choose') assert.equal(value.response.content, '');
      assert.equal(value.response.embeds[0].title, XP_KO.personalRoles.title);
      return value;
    };
    await handle('choose', { isButton: () => false, values: [shared] });
    await handle('give');
    const selectedGive = await handle('give-submit', {
      isButton: () => false,
      values: [bob],
    });
    assert.equal(members.get(bob).roleIds.includes(shared), false);
    const giveButton = selectedGive.response.components[0].components[0];
    assert.equal(giveButton.label, '추가');
    assert.equal(giveButton.style, 1);
    const stranger = messageInteraction(giveButton.custom_id, message, {
      user: { id: bob },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      stranger,
      { active: true },
      () => false,
    );
    assert.ok(stranger.response.flags);
    assert.equal(members.get(bob).roleIds.includes(shared), false);
    await handle('give-confirm', { customId: giveButton.custom_id });
    assert.ok(members.get(bob).roleIds.includes(shared));
    await handle('remove');
    const selectedRemove = await handle('remove-submit', {
      isButton: () => false,
      values: [bob],
    });
    assert.ok(members.get(bob).roleIds.includes(shared));
    const removeButton = selectedRemove.response.components[0].components[0];
    assert.equal(removeButton.label, '제거');
    assert.equal(removeButton.style, 4);
    await handle('remove-confirm', { customId: removeButton.custom_id });
    assert.equal(members.get(bob).roleIds.includes(shared), false);
    const ranking = await handle('ranking');
    assert.match(
      ranking.response.embeds[0].description,
      new RegExp(`<@${alice}>`),
    );
    const back = messageInteraction(
      message.components.at(-1).components[0].custom_id,
      message,
    );
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      back,
      { active: true },
      () => false,
    );
    assert.equal(back.updated, true);
    assert.ok(
      message.components
        .flatMap((control) => control.components)
        .some((control) => control.label === XP_KO.personalRoles.shop),
    );
    assert.equal(message.id, messageId);
  });

  it('opens a modal without deferral and updates its originating management message on submit', async () => {
    const message = {
      id: request(),
      embeds: [{ title: XP_KO.personalRoles.title }],
    };
    const messageId = message.id;
    const handle = (value) =>
      handlePersonalRoleInteraction(
        economy.personalRoles,
        value,
        { active: true },
        () => false,
      );
    const open = messageInteraction(`xppr:name:${alice}:${personal}`, message);
    await handle(open);
    assert.ok(open.modal);
    assert.equal(open.deferred, undefined);
    const submit = messageInteraction(open.modal.custom_id, message, {
      isButton: () => false,
      isModalSubmit: () => true,
      isFromMessage: () => true,
      fields: { getTextInputValue: () => '새 이름' },
    });
    await handle(submit);
    assert.equal(submit.updated, true);
    assert.equal(submit.replied, undefined);
    assert.equal(message.id, messageId);
    assert.equal(submit.response.embeds[0].title, XP_KO.personalRoles.title);
    assert.equal(roles.find((role) => role.id === personal).name, '새 이름');
  });

  it('uses a private follow-up instead of editing a public acknowledged interaction for another shopper', async () => {
    const other = interaction(`xppr:buy-quota:${alice}:${personal}`, {
      user: { id: bob },
      deferred: true,
      async followUp(value) {
        this.privateResponse = value;
      },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      other,
      { active: true },
      () => false,
    );
    assert.equal(other.response, undefined);
    assert.equal(
      other.privateResponse.content,
      XP_KO.errors.PERSONAL_ROLE_OTHER_SHOP,
    );
    assert.equal(other.privateResponse.flags, 64);
  });

  it('purchases cumulative quota upgrades atomically and replays a confirmation without another debit', async () => {
    store.transaction(() =>
      store.applyXp(guildId, alice, 300000000, {
        kind: 'adjust',
        key: 'shop-funds',
        timestamp: now,
      }),
    );
    const service = economy.personalRoles;
    const context = await authorize();
    const key = request();
    const initial = balance();
    const first = await service.purchase(context, key, 'quota', 100000);
    assert.equal(first.maxRecipients, 3);
    assert.equal(balance(), initial - 100000000);
    assert.deepEqual(
      await service.purchase(context, key, 'quota', 100000),
      first,
    );
    assert.equal(balance(), initial - 100000000);
    const second = await service.purchase(
      await authorize(),
      request(),
      'quota',
      100000,
    );
    assert.equal(second.maxRecipients, 4);
    assert.equal(balance(), initial - 200000000);
    assert.equal(service.settings().version, context.settings.version + 2);
    assert.equal(
      store.database
        .prepare("SELECT count(*) AS n FROM xp_ledger WHERE kind='purchase'")
        .get().n,
      2,
    );
    await rejected(
      economy.execute('settings.update', XP_OWNER_ID, {
        section: 'personalroles',
        version: context.settings.version,
        patch: { owners: context.settings.value.owners },
      }),
      'SETTINGS_CONFLICT',
    );
    members.get(bob).roleIds = [shared];
    members.get(bot).roleIds = [shared];
    await service.share(await authorize(), alice, false);
    assert.deepEqual(members.get(alice).roleIds, [shared]);
  });

  it('creates and registers the last shared role once without granting it to the owner', async () => {
    await save({
      owners: [{ ...configuration().owners[0], sharedRoleId: null }],
    });
    roles.find((role) => role.id === personal).name = 'Example Personal';
    const message = { content: '', embeds: [], components: [] };
    const handle = (value) =>
      handlePersonalRoleInteraction(
        economy.personalRoles,
        value,
        { active: true },
        () => false,
      );
    const opening = messageInteraction(
      `xppr:shop:${alice}:${personal}`,
      message,
    );
    await handle(opening);
    assert.equal(
      opening.response.components[0].components[0].options.find(
        (option) => option.default,
      ).value,
      'creation',
    );
    assert.equal(opening.response.components[1].components[0].disabled, false);
    const buy = messageInteraction(
      opening.response.components[1].components[0].custom_id,
      message,
    );
    await handle(buy);
    const confirmationId = buy.response.components[0].components[0].custom_id;
    const confirmation = messageInteraction(confirmationId, message);
    await handle(confirmation);
    const createdId = '999999999999999991';
    assert.equal(
      economy.personalRoles.registration(alice).sharedRoleId,
      createdId,
    );
    assert.equal(sharedRoleRange(roles).at(-1).id, createdId);
    assert.equal(
      roles.find((role) => role.id === createdId).name,
      'Example Personal 나눔',
    );
    assert.equal(balance(), 0);
    assert.equal(members.get(alice).roleIds.includes(createdId), false);
    assert.deepEqual(
      calls.map((call) => call[0]),
      ['create', 'position'],
    );
    assert.match(message.embeds[0].description, /나눔역 순서 가장 마지막/);
    const repeat = messageInteraction(confirmationId, message);
    await handle(repeat);
    assert.deepEqual(repeat.response, confirmation.response);
    assert.equal(calls.length, 2);
    assert.equal(balance(), 0);
  });

  it('blocks creation for existing roles and quota purchases without a shared role before charging', async () => {
    const service = economy.personalRoles;
    await rejected(
      service.purchase(await authorize(), request(), 'creation', 100000),
      'PERSONAL_ROLE_SHARED_OWNED',
    );
    await save({
      owners: [{ ...configuration().owners[0], sharedRoleId: null }],
    });
    await rejected(
      service.purchase(await authorize(), request(), 'quota', 100000),
      'PERSONAL_ROLE_NO_SHARED',
    );
    const selection = interaction(`xppr:shop:${alice}:${personal}`, {
      values: ['quota'],
    });
    await handlePersonalRoleInteraction(
      service,
      selection,
      { active: true },
      () => false,
    );
    assert.equal(selection.response.components[1].components[0].disabled, true);
    await rejected(
      service.purchase(await authorize(), request(), 'creation', 99999),
      'PERSONAL_ROLE_STALE',
    );
    await save({
      shop: { ...service.settings().value.shop, creationEnabled: false },
    });
    await rejected(
      service.purchase(await authorize(), request(), 'creation', 100000),
      'PERSONAL_ROLE_PRODUCT_DISABLED',
    );
    assert.equal(balance(), 100000000);
    assert.deepEqual(calls, []);
  });

  it('deletes a newly created role and refunds a definite positioning failure', async () => {
    await configureLogs({ personalRolePurchase: channel });
    await save({
      owners: [{ ...configuration().owners[0], sharedRoleId: null }],
    });
    discord.positionCreatedPersonalRole = async () => {
      throw new XpError('UNSAFE_ROLE');
    };
    const key = request();
    await rejected(
      economy.personalRoles.purchase(
        await authorize(),
        key,
        'creation',
        100000,
      ),
      'PERSONAL_ROLE_CREATION_REFUNDED',
    );
    assert.equal(balance(), 100000000);
    assert.equal(economy.personalRoles.registration(alice).sharedRoleId, null);
    assert.equal(economy.personalRoles.creation(key).state, 'refunded');
    assert.equal(logRecords().length, 1);
    assert.ok(logRecords()[0].payload_json.includes('갠역 상점 구매 취소'));
    assert.ok(logRecords()[0].payload_json.includes('나눔역 개설'));
    assert.ok(!logRecords()[0].payload_json.includes('갠역 상점 구매 완료'));
    assert.deepEqual(
      calls.map((call) => call[0]),
      ['create', 'delete'],
    );
    assert.equal(
      roles.some((role) => role.id === '999999999999999991'),
      false,
    );
  });

  it('retains uncertain creations for review and prevents repeated charges or new purchases', async () => {
    await save({
      owners: [{ ...configuration().owners[0], sharedRoleId: null }],
    });
    discord.createSharedPersonalRole = async () => {
      throw new Error('connection lost');
    };
    const key = request();
    const service = economy.personalRoles;
    await rejected(
      service.purchase(await authorize(), key, 'creation', 100000),
      'PERSONAL_ROLE_PENDING',
    );
    await rejected(
      service.purchase(await authorize(), key, 'creation', 100000),
      'PERSONAL_ROLE_PENDING',
    );
    await rejected(
      service.purchase(await authorize(), request(), 'creation', 100000),
      'PERSONAL_ROLE_PENDING',
    );
    assert.equal(balance(), 0);
    assert.equal(service.creation(key).state, 'review');
    const admin = await economy.trusted(XP_OWNER_ID);
    assert.equal(service.status(admin).items[0].product, 'creation');
    const result = await service.review(admin, {
      requestId: key,
      resolution: 'refund',
    });
    assert.equal(result.state, 'refunded');
    assert.equal(balance(), 100000000);
    assert.deepEqual(calls, []);
  });

  it('recovers a known created role without deleting an unverified role or charging twice', async () => {
    await save({
      owners: [{ ...configuration().owners[0], sharedRoleId: null }],
      channelIds: [channel],
    });
    const create = discord.createSharedPersonalRole;
    discord.createSharedPersonalRole = async (name, expected) => {
      await create(name, { ...expected, onCreated() {} });
      throw new Error('response lost');
    };
    const key = request();
    const service = economy.personalRoles;
    await rejected(
      service.purchase(await authorize(), key, 'creation', 100000),
      'PERSONAL_ROLE_PENDING',
    );
    const createdId = '999999999999999991';
    const admin = await economy.trusted(XP_OWNER_ID);
    await rejected(
      service.review(admin, {
        requestId: key,
        resolution: 'refund',
        roleId: createdId,
      }),
      'PERSONAL_ROLE_STALE',
    );
    assert.equal(service.creation(key).role_id, null);
    const result = await service.review(admin, {
      requestId: key,
      resolution: 'complete',
      roleId: createdId,
    });
    assert.equal(result.roleId, createdId);
    assert.equal(service.registration(alice).sharedRoleId, createdId);
    assert.equal(sharedRoleRange(roles).at(-1).id, createdId);
    assert.equal(balance(), 0);
    assert.deepEqual(
      calls.map((call) => call[0]),
      ['create', 'position'],
    );
  });

  it('migrates schema 35 by adding an empty creation queue without changing existing tables', () => {
    store.database.exec(
      'DROP TABLE xp_personal_role_creations; PRAGMA user_version=35;',
    );
    const tables = store.database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all();
    const rows = tables.map(({ name }) =>
      store.database.prepare(`SELECT * FROM "${name}"`).all(),
    );
    migrateXpDatabase(store.database);
    assert.equal(
      store.database.prepare('PRAGMA user_version').get().user_version,
      37,
    );
    tables.forEach(({ name }, index) =>
      assert.deepEqual(
        store.database.prepare(`SELECT * FROM "${name}"`).all(),
        rows[index],
      ),
    );
    assert.equal(
      store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_personal_role_creations')
        .get().n,
      0,
    );
  });

  it('rejects unavailable, stale, capped and unaffordable shop purchases without changing XP or registration', async () => {
    const service = economy.personalRoles;
    await save({
      owners: [{ ...service.registration(alice), maxRecipients: 5 }],
    });
    const initial = balance();
    await rejected(
      service.purchase(await authorize(), request(), 'channel', 500000),
      'INVALID_BALANCE',
    );
    assert.equal(service.registration(alice).hasDedicatedChannel, false);
    assert.equal(
      store.database
        .prepare('SELECT count(*) AS n FROM xp_personal_role_notices')
        .get().n,
      0,
    );
    const shop = service.settings().value.shop;
    await save({ shop: { ...shop, quotaEnabled: false } });
    await rejected(
      service.purchase(await authorize(), request(), 'quota', 100000),
      'PERSONAL_ROLE_PRODUCT_DISABLED',
    );
    await save({ shop: { ...shop, quotaCostXp: 100001 } });
    await rejected(
      service.purchase(await authorize(), request(), 'quota', 100000),
      'PERSONAL_ROLE_STALE',
    );
    await save({
      shop,
      owners: [{ ...service.registration(alice), maxRecipients: 1000 }],
    });
    await rejected(
      service.purchase(await authorize(), request(), 'quota', 100000),
      'PERSONAL_ROLE_MAXIMUM',
    );
    await save({
      owners: [{ ...service.registration(alice), sharedRoleId: null }],
    });
    await rejected(
      service.purchase(await authorize(), request(), 'quota', 100000),
      'PERSONAL_ROLE_NO_SHARED',
    );
    assert.equal(balance(), initial);
    assert.equal(
      store.database
        .prepare(
          "SELECT count(*) AS n FROM xp_requests WHERE action='personalroles.purchase'",
        )
        .get().n,
      0,
    );
  });

  it('records a dedicated-channel purchase once and retries its new administrator notice after restart', async () => {
    store.transaction(() =>
      store.applyXp(guildId, alice, 1000000000, {
        kind: 'adjust',
        key: 'channel-funds',
        timestamp: now,
      }),
    );
    const service = economy.personalRoles;
    await save({
      owners: [{ ...service.registration(alice), maxRecipients: 5 }],
    });
    const context = await authorize();
    const key = request();
    const initial = balance();
    const result = await service.purchase(context, key, 'channel', 500000);
    assert.equal(result.hasDedicatedChannel, true);
    assert.equal(service.registration(alice).hasDedicatedChannel, true);
    assert.equal(balance(), initial - 500000000);
    assert.deepEqual(
      await service.purchase(context, key, 'channel', 500000),
      result,
    );
    await rejected(
      service.purchase(await authorize(), request(), 'channel', 500000),
      'PERSONAL_ROLE_CHANNEL_OWNED',
    );
    const attempts = [];
    discord.personalRoleNotice = async (...args) => {
      attempts.push(args);
      if (attempts.length === 1)
        throw Object.assign(new Error(), { code: 50013 });
      return { id: bob };
    };
    await Promise.all([service.tick(), service.tick()]);
    assert.equal(attempts.length, 1);
    assert.equal(
      store.database
        .prepare('SELECT attempts FROM xp_personal_role_notices')
        .get().attempts,
      1,
    );
    assert.ok(
      store.database
        .prepare(
          "SELECT 1 FROM xp_audit WHERE json_extract(details_json,'$.code')='PERSONAL_ROLE_NOTICE_FAILED'",
        )
        .get(),
    );
    now += 5000;
    const restored = new XpPersonalRoles(economy);
    await restored.tick();
    await restored.tick();
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0][0], channel);
    assert.equal(
      attempts[0][1].content,
      `<@&${PERSONAL_ROLE_CHANNEL_ADMIN_ROLE_ID}>`,
    );
    assert.match(
      attempts[0][1].embeds[0].description,
      new RegExp(`<@${alice}>`),
    );
    assert.doesNotMatch(attempts[0][1].embeds[0].description, /개인역할|<@&/);
    assert.match(attempts[0][1].embeds[0].description, /500,000xp/);
    assert.equal(attempts[0][2], `p${key}`);
    assert.equal(attempts[1][2], attempts[0][2]);
    assert.equal(
      store.database.prepare('SELECT state FROM xp_personal_role_notices').get()
        .state,
      'sent',
    );
    assert.equal(balance(), initial - 500000000);
    assert.equal(service.registration(alice).maxRecipients, 5);
    assert.deepEqual(calls, []);
  });

  it('shows four personal-shop products and binds purchase receipts to the confirmation, not each click', async () => {
    const initial = interaction();
    const handle = (value) =>
      handlePersonalRoleInteraction(
        economy.personalRoles,
        value,
        { active: true },
        () => false,
      );
    await handle(initial);
    assert.doesNotMatch(initial.response.embeds[0].description, /순서 상승/);
    assert.ok(
      initial.response.components
        .flatMap((control) => control.components)
        .some((control) => control.label === XP_KO.personalRoles.shop),
    );
    assert.equal(
      initial.response.components
        .flatMap((control) => control.components)
        .some((control) => control.label === XP_KO.personalRoles.promote),
      false,
    );
    assert.ok(
      initial.response.components.every(
        (control) => control.components.length <= 5,
      ),
    );
    const shop = interaction(`xppr:shop:${alice}:${personal}`, {
      values: ['quota'],
    });
    await handle(shop);
    assert.equal(shop.response.embeds[0].fields.length, 4);
    assert.deepEqual(
      shop.response.components[0].components[0].options.map(
        (option) => option.value,
      ),
      ['promotion', 'quota', 'channel', 'creation'],
    );
    const buy = interaction(
      shop.response.components[1].components[0].custom_id,
    );
    await handle(buy);
    const customId = buy.response.components[0].components[0].custom_id;
    assert.ok(customId.endsWith(`:${buy.id}`));
    assert.ok(customId.length <= 100);
    const confirm = interaction(customId);
    await handle(confirm);
    assert.match(confirm.response.embeds[0].description, /나눔 인원 한도: 3명/);
    assert.equal(balance(), 0);
    const repeat = interaction(customId);
    await handle(repeat);
    assert.deepEqual(repeat.response, confirm.response);
    assert.equal(economy.personalRoles.registration(alice).maxRecipients, 3);
    assert.equal(balance(), 0);
    const forged = interaction(customId, { user: { id: bob } });
    await handle(forged);
    assert.equal(
      forged.response.content,
      XP_KO.errors.PERSONAL_ROLE_OTHER_SHOP,
    );
    assert.equal(forged.response.flags, 64);
  });

  it('archives sent channel notices while preserving unresolved notifications', async () => {
    store.transaction(() =>
      store.applyXp(guildId, alice, 1000000000, {
        kind: 'adjust',
        key: 'notice-funds',
        timestamp: now,
      }),
    );
    const service = economy.personalRoles;
    await save({
      owners: [{ ...service.registration(alice), maxRecipients: 5 }],
    });
    const first = request();
    await service.purchase(await authorize(), first, 'channel', 500000);
    store.database
      .prepare(
        "UPDATE xp_personal_role_notices SET state='sent',notified_at=? WHERE request_id=?",
      )
      .run(now - HISTORY_RETENTION_MS - 1, first);
    await save({
      owners: [{ ...service.registration(alice), hasDedicatedChannel: false }],
    });
    const pending = request();
    await service.purchase(await authorize(), pending, 'channel', 500000);
    store.transaction(() => archiveXpHistory(store.database, now));
    assert.deepEqual(
      store.database
        .prepare('SELECT request_id FROM xp_personal_role_notices')
        .all()
        .map((row) => row.request_id),
      [pending],
    );
  });

  it('adds only an empty indexed notice queue when migrating schema 33', () => {
    store.database.exec(
      'DROP TABLE xp_personal_role_notices; PRAGMA user_version=33;',
    );
    const tables = store.database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all()
      .map(({ name }) => name);
    const rows = tables.map((table) =>
      store.database.prepare(`SELECT * FROM "${table}"`).all(),
    );
    migrateXpDatabase(store.database);
    assert.equal(
      store.database.prepare('PRAGMA user_version').get().user_version,
      37,
    );
    tables.forEach((table, index) =>
      assert.deepEqual(
        store.database.prepare(`SELECT * FROM "${table}"`).all(),
        rows[index],
        table,
      ),
    );
    assert.equal(
      store.database
        .prepare('SELECT count(*) AS n FROM xp_personal_role_notices')
        .get().n,
      0,
    );
    assert.match(
      store.database
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM xp_personal_role_notices WHERE guild_id=? AND state='pending' AND available_at<=? ORDER BY available_at,request_id LIMIT 1",
        )
        .all(guildId, now)
        .map(({ detail }) => detail)
        .join(' '),
      /xp_personal_role_notice_pending/,
    );
  });

  it('validates shop settings and optional dedicated-channel flags without rejecting legacy registrations', () => {
    assert.equal(validPersonalRoleSettings(configuration()), true);
    const value = economy.personalRoles.settings().value;
    assert.equal(validPersonalRoleSettings(value), true);
    assert.equal(value.shop.quotaCostXp, 100000);
    assert.equal(value.shop.channelCostXp, 500000);
    assert.equal(
      validPersonalRoleSettings({
        ...value,
        shop: { ...value.shop, channelCostXp: 0 },
      }),
      false,
    );
    assert.equal(
      validPersonalRoleSettings({
        ...value,
        shop: { ...value.shop, quotaEnabled: 'true' },
      }),
      false,
    );
    assert.equal(
      validPersonalRoleSettings({
        ...value,
        owners: [{ ...value.owners[0], hasDedicatedChannel: 'true' }],
      }),
      false,
    );
  });

  it('requires dashboard registration rather than an eligibility role and honors channel parents', async () => {
    members.get(bob).roleIds = [PERSONAL_ROLE_ACCESS_ID];
    await rejected(
      economy.personalRoles.authorize(bob, channel),
      'PERSONAL_ROLE_OWNER_ONLY',
    );
    assert.equal((await authorize()).owner.userId, alice);
    await save({ channelIds: [channel] });
    await rejected(
      economy.personalRoles.authorize(alice, bob),
      'PERSONAL_ROLE_CHANNEL',
    );
    assert.equal(
      (await economy.personalRoles.authorize(alice, bob, channel)).owner.userId,
      alice,
    );
  });

  it('migrates schema 28 by adding only an empty move table and preserves every existing table row', () => {
    store.database.exec(`
      DROP TABLE xp_personal_role_moves;
      DELETE FROM xp_settings WHERE section='personalroles';
      PRAGMA user_version=28;
    `);
    const tables = store.database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all()
      .map(({ name }) => name);
    const before = tables.map((table) =>
      store.database.prepare(`SELECT * FROM "${table}"`).all(),
    );
    migrateXpDatabase(store.database);
    assert.equal(
      store.database.prepare('PRAGMA user_version').get().user_version,
      32,
    );
    tables.forEach((table, index) => {
      assert.deepEqual(
        store.database.prepare(`SELECT * FROM "${table}"`).all(),
        before[index],
        table,
      );
    });
    assert.equal(
      store.database
        .prepare('SELECT count(*) AS n FROM xp_personal_role_moves')
        .get().n,
      0,
    );
    const plan = store.database
      .prepare(
        'EXPLAIN QUERY PLAN SELECT rowid FROM xp_personal_role_moves WHERE completed_at<? LIMIT 500',
      )
      .all(now)
      .map(({ detail }) => detail)
      .join(' ');
    assert.match(plan, /xp_personal_role_history/);
    migrateXpDatabase(store.database);
    assert.deepEqual(store.settings(guildId, 'personalroles').value, {
      owners: [],
      channelIds: [],
      promotionCostXp: 25000,
    });
  });

  it('rejects duplicate owners, role aliases and invalid bounds or quotas', async () => {
    const invalid = configuration();
    invalid.owners.push({ ...invalid.owners[0], userId: bob });
    assert.equal(validPersonalRoleSettings(invalid), false);
    for (const maxRecipients of [-1, 1.5, 1001])
      assert.equal(
        validPersonalRoleSettings({
          ...configuration(),
          owners: [{ ...configuration().owners[0], maxRecipients }],
        }),
        false,
      );
    await rejected(
      save({
        owners: [
          {
            ...configuration().owners[0],
            sharedRoleId: above,
            personalRoleId: SHARED_ROLE_UPPER_ID,
          },
        ],
      }),
      'INVALID_SETTINGS',
    );
    roles.find((role) => role.id === shared).position = 21;
    await rejected(save(configuration()), 'PERSONAL_ROLE_BOUNDARIES');
  });

  it('rejects role-policy conflicts in both directions and checks real members', async () => {
    await rejected(
      economy.execute('settings.update', XP_OWNER_ID, {
        section: 'access',
        version: store.settings(guildId, 'access').version,
        patch: { adminRoles: { [shared]: ['personalroles.manage'] } },
      }),
      'PERSONAL_ROLE_CONFLICT',
    );
    await rejected(
      save({ owners: [{ ...configuration().owners[0], userId: above }] }),
      'INVALID_MEMBER',
    );
    await rejected(
      save({ owners: [{ ...configuration().owners[0], userId: bot }] }),
      'INVALID_MEMBER',
    );
  });

  it('edits both roles, clears the second color and guards feature support', async () => {
    for (const roleId of [personal, shared])
      await economy.personalRoles.edit(await authorize(), roleId, {
        name: ' new role ',
      });
    assert.deepEqual(
      calls.map((call) => call[1]),
      [personal, shared],
    );
    assert.equal(calls[0][2].name, 'new role');
    const colors = {
      primary_color: 0x112233,
      secondary_color: 0x445566,
      tertiary_color: null,
    };
    roles.find((role) => role.id === personal).gradientAvailable = false;
    await rejected(
      economy.personalRoles.edit(await authorize(), personal, { colors }),
      'PERSONAL_ROLE_GRADIENT',
    );
    await economy.personalRoles.edit(await authorize(), personal, {
      colors: { ...colors, secondary_color: null },
    });
    roles.find((role) => role.id === personal).iconAvailable = false;
    await rejected(
      economy.personalRoles.edit(await authorize(), personal, { icon: null }),
      'PERSONAL_ROLE_ICON_FEATURE',
    );
    await rejected(
      economy.personalRoles.edit(await authorize(), personal, {
        permissions: '8',
      }),
      'INVALID_TRANSACTION',
    );
  });

  it('rejects changed member-role snapshots or registrations while a control is in flight', async () => {
    const context = await authorize();
    store.observeMemberRoles(guildId, alice, [above], now + 1);
    await rejected(
      economy.personalRoles.edit(context, personal, { name: 'no' }),
      'PERSONAL_ROLE_STALE',
    );
    now += 2;
    const fresh = await authorize();
    await save({ promotionCostXp: 26000 });
    await rejected(
      economy.personalRoles.edit(fresh, personal, { name: 'no' }),
      'PERSONAL_ROLE_STALE',
    );
    assert.equal(calls.length, 0);
  });

  it('counts owners, manual grants and bots in the total quota and permits optional self-assignment', async () => {
    members.get(alice).roleIds.push(shared);
    members.get(bot).roleIds.push(shared);
    await save({
      owners: [{ ...configuration().owners[0], maxRecipients: 2 }],
    });
    await rejected(
      economy.personalRoles.share(await authorize(), bob, false),
      'PERSONAL_ROLE_LIMIT',
    );
    members.get(bob).roleIds.push(shared);
    assert.deepEqual(
      await economy.personalRoles.share(await authorize(), bob, false),
      { changed: false },
    );
    assert.deepEqual(
      await economy.personalRoles.share(await authorize(), bob, true),
      { changed: true },
    );
    await save({
      owners: [{ ...configuration().owners[0], maxRecipients: 3 }],
    });
    await economy.personalRoles.share(await authorize(), bob, false);
    assert.deepEqual(
      calls.map((call) => call[0]),
      ['remove', 'give'],
    );
    await rejected(
      economy.personalRoles.share(await authorize(), bot, true),
      'INVALID_MEMBER',
    );
    assert.deepEqual(
      await economy.personalRoles.share(await authorize(), alice, true),
      { changed: true },
    );
    assert.deepEqual(
      await economy.personalRoles.share(await authorize(), alice, false),
      { changed: true },
    );
    const removable = await economy.personalRoles.recipients(await authorize());
    assert.ok(removable.some((member) => member.userId === alice));
    assert.ok(removable.every((member) => !member.bot));
  });

  it('serializes grants so concurrent requests cannot exceed the quota', async () => {
    const context = await authorize();
    let finish;
    const original = discord.personalRoleMembers;
    discord.personalRoleMembers = async (...args) => {
      await new Promise((resolve) => {
        finish = resolve;
      });
      return original(...args);
    };
    const pending = economy.personalRoles.share(context, bob, false);
    await Promise.resolve();
    await Promise.resolve();
    await rejected(
      economy.personalRoles.share(context, bob, false),
      'PERSONAL_ROLE_BUSY',
    );
    finish();
    await pending;
    assert.equal(calls.length, 1);
  });

  it('charges exactly 25000 XP once for one adjacent move and keeps the upper boundary', async () => {
    const id = request();
    const context = await authorize();
    assert.equal(
      (await economy.personalRoles.promote(context, id, 25000)).state,
      'completed',
    );
    assert.equal(balance(), 75000000);
    assert.deepEqual(calls, [['promote', shared, above]]);
    await economy.personalRoles.promote(context, id, 25000);
    assert.equal(balance(), 75000000);
    assert.equal(calls.length, 1);
    assert.deepEqual(
      await economy.personalRoles.promote(await authorize(), request(), 25000),
      { highest: true },
    );
    assert.equal(balance(), 75000000);
    assert.equal(sharedRoleRange(roles)[0].id, shared);
  });

  it('does not charge for the highest role or a stale quoted cost', async () => {
    await rejected(
      economy.personalRoles.promote(await authorize(), request(), 1),
      'PERSONAL_ROLE_STALE',
    );
    roles.find((role) => role.id === shared).position = 19;
    roles.find((role) => role.id === above).position = 18;
    assert.deepEqual(
      await economy.personalRoles.promote(await authorize(), request(), 25000),
      { highest: true },
    );
    assert.equal(balance(), 100000000);
    assert.equal(calls.length, 0);
    assert.equal(
      store.database
        .prepare('SELECT count(*) AS n FROM xp_personal_role_moves')
        .get().n,
      0,
    );
  });

  it('enforces the 12-hour success cooldown with the exact boundary', async () => {
    await economy.personalRoles.promote(await authorize(), request(), 25000);
    roles.find((role) => role.id === shared).position = 18;
    roles.find((role) => role.id === above).position = 19;
    now += PERSONAL_ROLE_COOLDOWN_MS - 1;
    await rejected(
      economy.personalRoles.promote(await authorize(), request(), 25000),
      'PERSONAL_ROLE_COOLDOWN',
    );
    now += 1;
    await economy.personalRoles.promote(await authorize(), request(), 25000);
    assert.equal(balance(), 50000000);
  });

  it('refunds definite hierarchy or guard failures without starting the cooldown', async () => {
    await configureLogs({ personalRolePurchase: channel });
    discord.promotePersonalRole = async () => {
      throw Object.assign(new Error('forbidden'), { status: 403 });
    };
    await assert.rejects(
      economy.personalRoles.promote(await authorize(), request(), 25000),
    );
    assert.equal(balance(), 100000000);
    assert.equal(logRecords().length, 1);
    assert.ok(logRecords()[0].payload_json.includes('나눔역 순서 상승'));
    assert.ok(logRecords()[0].payload_json.includes('경험치 반환 완료'));
    assert.equal(
      store.database.prepare('SELECT state FROM xp_personal_role_moves').get()
        .state,
      'refunded',
    );
    discord.promotePersonalRole = async (_roleId, _above, expected) => {
      roles.find((role) => role.id === shared).position = 21;
      expected.guard(roles);
    };
    await rejected(
      economy.personalRoles.promote(await authorize(), request(), 25000),
      'PERSONAL_ROLE_STALE',
    );
    assert.equal(balance(), 100000000);
  });

  it('keeps transport uncertainty durable, blocks repeat charges and requires administrator review', async () => {
    const id = request();
    discord.promotePersonalRole = async () => {
      throw new Error('connection lost');
    };
    await rejected(
      economy.personalRoles.promote(await authorize(), id, 25000),
      'PERSONAL_ROLE_PENDING',
    );
    assert.equal(balance(), 75000000);
    await rejected(
      economy.personalRoles.promote(await authorize(), request(), 25000),
      'PERSONAL_ROLE_PENDING',
    );
    await rejected(save({ owners: [] }), 'PERSONAL_ROLE_PENDING');
    await rejected(
      economy.execute('personalroles.review', alice, {
        requestId: id,
        resolution: 'refund',
      }),
      'FORBIDDEN',
    );
    const pending = await economy.execute('personalroles.status', XP_OWNER_ID);
    assert.equal(pending.items[0].requestId, id);
    await economy.execute('personalroles.review', XP_OWNER_ID, {
      requestId: id,
      resolution: 'refund',
    });
    assert.equal(balance(), 100000000);
    await rejected(
      economy.execute('personalroles.review', XP_OWNER_ID, {
        requestId: id,
        resolution: 'refund',
      }),
      'PERSONAL_ROLE_STALE',
    );
  });

  it('recovers interrupted moves and does not restore XP erased by an account reset', async () => {
    await configureLogs({ personalRolePurchase: channel });
    const id = request();
    discord.promotePersonalRole = async () => {
      throw new Error('connection lost');
    };
    await rejected(
      economy.personalRoles.promote(await authorize(), id, 25000),
      'PERSONAL_ROLE_PENDING',
    );
    store.database
      .prepare("UPDATE xp_personal_role_moves SET state='pending'")
      .run();
    economy.personalRoles = new XpPersonalRoles(economy);
    assert.equal(economy.personalRoles.move(id).state, 'review');
    store.database
      .prepare(
        'UPDATE xp_members SET xp_milli=0,reset_version=reset_version+1 WHERE user_id=?',
      )
      .run(alice);
    const result = await economy.execute('personalroles.review', XP_OWNER_ID, {
      requestId: id,
      resolution: 'refund',
    });
    assert.equal(result.state, 'refund_forfeited');
    assert.equal(balance(), 0);
    assert.equal(logRecords().length, 1);
    const body = logRecords()[0].payload_json;
    assert.ok(body.includes('초기화로 경험치 반환 없음'));
    assert.ok(body.includes('돌려받은 경험치'));
    assert.ok(body.includes(XP_KO.xpValue(0)));
    assert.ok(body.includes(`<@${XP_OWNER_ID}>`));
    assert.ok(body.includes(`<@${alice}>`));
  });

  it('renders private owner-bound controls, modal uploads and clickable rankings', async () => {
    const initial = interaction();
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      initial,
      { active: true },
      () => false,
    );
    assert.equal(initial.deferValue.flags, MessageFlags.Ephemeral);
    assert.ok(
      initial.response.embeds[0].description.includes('나눔 한도: 2명'),
    );
    assert.equal(
      initial.response.components[0].components[0].options.length,
      2,
    );
    const modal = interaction(`xppr:icon:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      modal,
      { active: true },
      () => false,
    );
    assert.equal(modal.deferred, undefined);
    assert.equal(modal.modal.components[0].component.type, 19);
    const ranking = interaction(`xppr:ranking:${alice}:${shared}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      ranking,
      { active: true },
      () => false,
    );
    assert.equal(ranking.deferValue.flags, MessageFlags.Ephemeral);
    assert.equal(
      ranking.response.content,
      `1번: ${XP_KO.personalRoles.unregisteredOwner} - <@&${above}>\n2번: <@${alice}> - <@&${shared}>`,
    );
    assert.deepEqual(ranking.response.allowedMentions, { parse: [] });
    const forged = interaction(`xppr:name:${bob}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      forged,
      { active: true },
      () => false,
    );
    assert.equal(
      forged.response.content,
      XP_KO.errors.PERSONAL_ROLE_OTHER_CONTROL,
    );
    assert.equal(forged.response.flags, 64);
    assert.equal(forged.modal, undefined);
    assert.equal(
      personalRoleModal('color', alice, shared).components.length,
      2,
    );
  });

  it('lets personal-only owners view the shared ranking without exposing shared-role mutations', async () => {
    await save({
      owners: [
        { ...configuration().owners[0], sharedRoleId: null, maxRecipients: 0 },
      ],
    });
    const initial = interaction();
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      initial,
      { active: true },
      () => false,
    );
    const controls = initial.response.components.flatMap(
      (component) => component.components,
    );
    assert.equal(
      controls.some((control) => control.label === XP_KO.personalRoles.ranking),
      true,
    );
    assert.equal(
      controls.some((control) => control.label === XP_KO.personalRoles.give),
      false,
    );
    const ranking = interaction(`xppr:ranking:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      ranking,
      { active: true },
      () => false,
    );
    assert.match(ranking.response.content, new RegExp(`<@&${shared}>`));
  });

  it('only lists current removable holders and preserves the native grant picker', async () => {
    for (const userId of [bob, bot]) members.get(userId).roleIds.push(shared);
    members.get(bob).displayName = '나눔 보유자';
    members.get(bob).username = '.sample.user.';
    const removal = interaction(`xppr:remove:${alice}:${shared}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      removal,
      { active: true },
      () => false,
    );
    const select = removal.response.components[0].components[0];
    assert.equal(select.type, 3);
    assert.deepEqual(select.options, [
      {
        label: '나눔 보유자',
        description: '디스코드 ID: .sample.user.',
        value: bob,
      },
    ]);
    assert.equal(removal.deferValue.flags, MessageFlags.Ephemeral);
    assert.equal(removal.response.components[1].components[0].disabled, true);
    assert.equal(removal.response.components[1].components[0].style, 4);
    const giving = interaction(`xppr:give:${alice}:${shared}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      giving,
      { active: true },
      () => false,
    );
    assert.equal(giving.response.components[0].components[0].type, 5);
    assert.equal(giving.response.components[1].components[0].disabled, true);
    assert.equal(giving.response.components[1].components[0].style, 1);
    members.get(bob).roleIds = [];
    const stale = interaction(select.custom_id, {
      isButton: () => false,
      values: [bob],
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      stale,
      { active: true },
      () => false,
    );
    const confirmation = interaction(
      stale.response.components[0].components[0].custom_id,
    );
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      confirmation,
      { active: true },
      () => false,
    );
    assert.equal(confirmation.response.content, XP_KO.personalRoles.unchanged);
    assert.equal(calls.length, 0);
    const empty = interaction(`xppr:remove:${alice}:${shared}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      empty,
      { active: true },
      () => false,
    );
    assert.equal(empty.response.content, XP_KO.personalRoles.noRecipients);
    assert.deepEqual(empty.response.components, []);
  });

  it('records the failed recipient-submission stage and never mutates roles when the holder lookup fails', async () => {
    discord.personalRoleMembers = async () => {
      throw Object.assign(new Error('private request'), {
        name: 'GatewayRateLimitError',
        data: { retry_after: 5 },
      });
    };
    const message = {
      content: '',
      embeds: [{ description: XP_KO.personalRoles.title }],
      components: [],
    };
    const submitted = messageInteraction(
      `xppr:give-confirm:${alice}:${shared}:0:${bob}`,
      message,
    );
    const original = JSON.stringify(message);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      submitted,
      { active: true },
      () => false,
    );
    assert.deepEqual(calls, []);
    assert.equal(submitted.response.content, XP_KO.commandFailure);
    assert.equal(submitted.response.flags, 64);
    assert.equal(submitted.updated, true);
    assert.equal(submitted.deletedReply, undefined);
    assert.equal(JSON.stringify(message), original);
    const record = JSON.parse(
      store.database
        .prepare(
          "SELECT details_json FROM xp_audit WHERE action='diagnostic.interaction' ORDER BY id DESC LIMIT 1",
        )
        .get().details_json,
    );
    assert.equal(record.componentAction, 'give-confirm');
    assert.equal(record.phase, 'share');
    assert.equal(record.deferred, true);
    assert.equal(record.error.code, 'GATEWAY_RATE_LIMITED');
    assert.equal(record.error.retryAfterMs, 5000);
  });

  it('paginates all current holders even over quota and rejects registrations changed during lookup', async () => {
    const ids = Array.from({ length: 27 }, (_, index) =>
      String(900000000000000000n + BigInt(index)),
    );
    ids.forEach((userId, index) =>
      members.set(userId, {
        userId,
        roleIds: [shared],
        bot: false,
        displayName: `Member ${String(index).padStart(2, '0')}`,
        username: `member.${index}`,
      }),
    );
    const first = interaction(`xppr:remove:${alice}:${shared}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      first,
      { active: true },
      () => false,
    );
    assert.deepEqual(
      first.response.components[0].components[0].options.map(
        (item) => item.value,
      ),
      ids.slice(0, 25),
    );
    const next = first.response.components[1].components[0];
    assert.equal(next.label, XP_KO.personalRoles.next);
    const second = interaction(next.custom_id);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      second,
      { active: true },
      () => false,
    );
    assert.deepEqual(
      second.response.components[0].components[0].options.map(
        (item) => item.value,
      ),
      ids.slice(25),
    );
    assert.equal(
      second.response.components[1].components[0].label,
      XP_KO.personalRoles.previous,
    );
    const context = await authorize();
    const original = discord.personalRoleMembers;
    discord.personalRoleMembers = async (...args) => {
      const holders = await original(...args);
      await save({ owners: [] });
      return holders;
    };
    await rejected(
      economy.personalRoles.recipients(context),
      'PERSONAL_ROLE_STALE',
    );
  });

  it('prefills current role names and colors while retaining placeholders without fetching before opening', async () => {
    const selected = roles.find((role) => role.id === personal);
    selected.colors = { primaryColor: 0x0012ab, secondaryColor: 0xcd3400 };
    selected.name = '현재 역할 이름';
    const rolesLookup = sinon.spy(discord, 'roles');
    const memberLookup = sinon.spy(discord, 'member');
    const name = interaction(`xppr:name:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      name,
      { active: true },
      () => false,
    );
    assert.equal(
      name.modal.components[0].components[0].placeholder,
      '현재 역할 이름',
    );
    assert.equal(
      name.modal.components[0].components[0].value,
      '현재 역할 이름',
    );
    const open = interaction(`xppr:color:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      open,
      { active: true },
      () => false,
    );
    const inputs = open.modal.components.map(
      (component) => component.components[0],
    );
    assert.deepEqual(
      inputs.map((input) => input.placeholder),
      ['#0012AB', '#CD3400'],
    );
    assert.deepEqual(
      inputs.map((input) => input.value),
      ['#0012AB', '#CD3400'],
    );
    assert.equal(open.deferred, undefined);
    assert.equal(rolesLookup.callCount, 0);
    assert.equal(memberLookup.callCount, 0);
    selected.colors = { primaryColor: 0, secondaryColor: null };
    const plain = interaction(`xppr:color:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      plain,
      { active: true },
      () => false,
    );
    assert.deepEqual(
      plain.modal.components.map(
        (component) => component.components[0].placeholder,
      ),
      ['#000000', XP_KO.personalRoles.colorPlaceholder],
    );
    assert.deepEqual(
      plain.modal.components.map((component) => component.components[0].value),
      ['#000000', ''],
    );
  });

  it('uses fresh modal and input identities with the current role name on every opening', async () => {
    const selected = roles.find((role) => role.id === personal);
    selected.name = '현재 역할';
    const first = interaction(`xppr:name:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      first,
      { active: true },
      () => false,
    );
    first.modal.components[0].components[0].value = '저장하지 않은 입력';
    selected.name = '실제 변경된 역할';
    const reopened = interaction(`xppr:name:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      reopened,
      { active: true },
      () => false,
    );
    const input = reopened.modal.components[0].components[0];
    assert.notEqual(reopened.modal.custom_id, first.modal.custom_id);
    assert.notEqual(
      input.custom_id,
      first.modal.components[0].components[0].custom_id,
    );
    assert.equal(input.value, '실제 변경된 역할');
    assert.equal(input.placeholder, '실제 변경된 역할');
    assert.ok(reopened.modal.custom_id.length <= 100);
    const submitted = interaction(reopened.modal.custom_id, {
      isButton: () => false,
      fields: {
        getTextInputValue: (id) => {
          assert.equal(id, input.custom_id);
          return '최종 역할 이름';
        },
      },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      submitted,
      { active: true },
      () => false,
    );
    assert.equal(
      submitted.response.content,
      `역할을 변경했습니다.\n대상 역할: <@&${personal}>\n이름: 실제 변경된 역할 → 최종 역할 이름`,
    );
    assert.deepEqual(calls, [['edit', personal, { name: '최종 역할 이름' }]]);
  });

  it('reads current colors from uniquely scoped fields when a fresh color modal is submitted', async () => {
    roles.find((role) => role.id === shared).colors = {
      primaryColor: 0x0012ab,
      secondaryColor: 0xcd3400,
    };
    const opened = interaction(`xppr:color:${alice}:${shared}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      opened,
      { active: true },
      () => false,
    );
    const inputs = opened.modal.components.map(
      (component) => component.components[0],
    );
    assert.deepEqual(
      inputs.map((input) => input.value),
      ['#0012AB', '#CD3400'],
    );
    assert.ok(inputs.every((input) => input.custom_id.includes(opened.id)));
    const values = new Map(
      inputs.map((input) => [input.custom_id, input.value]),
    );
    values.set(inputs[1].custom_id, '');
    const submitted = interaction(opened.modal.custom_id, {
      isButton: () => false,
      fields: {
        getTextInputValue: (id) => {
          assert.ok(values.has(id));
          return values.get(id);
        },
      },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      submitted,
      { active: true },
      () => false,
    );
    assert.equal(
      submitted.response.content,
      `역할을 변경했습니다.\n대상 역할: <@&${shared}>\n두 번째 색상: #CD3400 → 사용 안 함`,
    );
    assert.deepEqual(calls, [
      [
        'edit',
        shared,
        {
          colors: {
            primary_color: 0x0012ab,
            secondary_color: null,
            tertiary_color: null,
          },
        },
      ],
    ]);
  });

  it('reports both changed colors in hex and identifies submissions with no appearance change', async () => {
    const selected = roles.find((role) => role.id === personal);
    selected.colors = { primaryColor: 0x000001, secondaryColor: null };
    const submitted = interaction(`xppr:color-submit:${alice}:${personal}`, {
      isButton: () => false,
      fields: {
        getTextInputValue: (id) => (id === 'primary' ? '#0012ab' : '#ff0000'),
      },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      submitted,
      { active: true },
      () => false,
    );
    assert.equal(
      submitted.response.content,
      `역할을 변경했습니다.\n대상 역할: <@&${personal}>\n첫 번째 색상: #000001 → #0012AB\n두 번째 색상: 사용 안 함 → #FF0000`,
    );
    const unchanged = interaction(`xppr:name-submit:${alice}:${personal}`, {
      isButton: () => false,
      fields: { getTextInputValue: () => selected.name },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      unchanged,
      { active: true },
      () => false,
    );
    assert.equal(
      unchanged.response.content,
      `이미 요청한 상태입니다.\n대상 역할: <@&${personal}>`,
    );
    assert.deepEqual(submitted.response.allowedMentions, { parse: [] });
    assert.equal(submitted.deferValue.flags, MessageFlags.Ephemeral);
  });

  it('identifies the uploaded icon file in the private edit result without exposing its image data', async () => {
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.alloc(16),
    ]);
    sinon.stub(globalThis, 'fetch').resolves(new Response(png));
    const submitted = interaction(`xppr:icon-submit:${alice}:${personal}`, {
      isButton: () => false,
      fields: {
        getUploadedFiles: () => ({
          first: () => ({
            size: png.length,
            name: 'new *icon*.png',
            url: `https://cdn.discordapp.com/attachments/${guildId}/${alice}/image.png`,
          }),
        }),
      },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      submitted,
      { active: true },
      () => false,
    );
    assert.equal(
      submitted.response.content,
      `역할을 변경했습니다.\n대상 역할: <@&${personal}>\n아이콘: new \\*icon\\*.png로 변경`,
    );
    assert.ok(!JSON.stringify(submitted.response).includes('base64'));
    assert.equal(
      calls[0][2].icon,
      `data:image/png;base64,${png.toString('base64')}`,
    );
  });

  it('does not expose icon removal and rejects older removal controls', async () => {
    const panel = interaction();
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      panel,
      { active: true },
      () => false,
    );
    const controls = panel.response.components.flatMap(
      (component) => component.components,
    );
    assert.ok(
      controls.every(
        (control) =>
          control.label !== '아이콘 제거' &&
          !control.custom_id.includes(':clearIcon:'),
      ),
    );
    const old = interaction(`xppr:clearIcon:${alice}:${personal}`);
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      old,
      { active: true },
      () => false,
    );
    assert.equal(old.response.content, XP_KO.errors.PERSONAL_ROLE_STALE);
    assert.equal(calls.length, 0);
  });

  it('accepts modal submissions without the legacy role and rechecks dashboard registration for every control', async () => {
    const submitted = interaction(`xppr:name-submit:${alice}:${personal}`, {
      isButton: () => false,
      fields: { getTextInputValue: () => '등록 주인의 역할' },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      submitted,
      { active: true },
      () => false,
    );
    assert.equal(
      submitted.response.content,
      `역할을 변경했습니다.\n대상 역할: <@&${personal}>\n이름: ${personal} → 등록 주인의 역할`,
    );
    assert.deepEqual(calls, [['edit', personal, { name: '등록 주인의 역할' }]]);
    await save({ owners: [] });
    for (const customId of [
      undefined,
      `xppr:name:${alice}:${personal}`,
      `xppr:name-submit:${alice}:${personal}`,
    ]) {
      const revoked = interaction(customId, {
        member: { roles: [PERSONAL_ROLE_ACCESS_ID] },
      });
      await handlePersonalRoleInteraction(
        economy.personalRoles,
        revoked,
        { active: true },
        () => false,
      );
      assert.equal(
        revoked.response.content,
        XP_KO.errors.PERSONAL_ROLE_OWNER_ONLY,
      );
      assert.equal(revoked.modal, undefined);
      assert.equal(revoked.response.flags, 64);
      assert.equal(revoked.deferred, undefined);
    }
    assert.equal(calls.length, 1);
  });

  for (const origin of ['button', 'select', 'modal'])
    it(`opens a private response for a legacy public ${origin} without changing the public panel`, async () => {
      const message = {
        id: request(),
        flags: new MessageFlagsBitField(),
        embeds: [{ title: XP_KO.personalRoles.title }],
        components: [],
      };
      const original = JSON.stringify(message);
      const action =
        origin === 'modal'
          ? 'name-submit'
          : origin === 'select'
            ? 'choose'
            : 'shop';
      const value = interaction(`xppr:${action}:${alice}:${personal}`, {
        message,
        isButton: () => origin === 'button',
        isStringSelectMenu: () => origin === 'select',
        isModalSubmit: () => origin === 'modal',
        ...(origin === 'select' ? { values: [personal] } : {}),
        fields: { getTextInputValue: () => '새 역할 이름' },
        async deferUpdate() {
          assert.fail('Legacy public panels must not be updated');
        },
        async followUp() {
          assert.fail('Normal results need no additional follow-up');
        },
      });
      await handlePersonalRoleInteraction(
        economy.personalRoles,
        value,
        { active: true },
        () => false,
      );
      assert.deepEqual(value.deferValue, {
        flags: MessageFlags.Ephemeral,
      });
      assert.equal(value.updated, undefined);
      assert.equal(
        value.response.embeds[0].title,
        origin === 'button'
          ? XP_KO.personalRoles.shop
          : XP_KO.personalRoles.title,
      );
      assert.ok(value.response.components.length > 0);
      assert.equal(JSON.stringify(message), original);
    });

  it('keeps post-acknowledgement errors in the private command response without extra sends or deletion', async () => {
    discord.member = async () => {
      throw new XpError('UNAVAILABLE');
    };
    const initial = interaction(undefined, {
      async followUp() {
        assert.fail('A private deferred command can edit its error directly');
      },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      initial,
      { active: true },
      () => false,
    );
    assert.equal(initial.deferred, true);
    assert.equal(initial.deferValue.flags, MessageFlags.Ephemeral);
    assert.equal(initial.response.flags, undefined);
    assert.equal(initial.response.content, XP_KO.errors.UNAVAILABLE);
    assert.equal(initial.deletedReply, undefined);
    assert.deepEqual(calls, []);
  });

  it('contains failed error replies instead of leaking an unhandled rejection', async () => {
    const initial = interaction(undefined, {
      user: { id: bob },
      async reply() {
        throw new XpError('UNAVAILABLE');
      },
    });
    await handlePersonalRoleInteraction(
      economy.personalRoles,
      initial,
      { active: true },
      () => false,
    );
    assert.equal(
      store.database
        .prepare(
          "SELECT count(*) AS n FROM xp_audit WHERE action='diagnostic.interaction'",
        )
        .get().n,
      2,
    );
  });
});

describe('Personal role icon downloads', () => {
  const attachment = {
    size: 24,
    url: 'https://cdn.discordapp.com/attachments/111111111111111111/222222222222222222/image.png?ex=example',
  };
  it('only fetches bounded Discord attachments and validates the actual image signature', async () => {
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.alloc(16),
    ]);
    const fetcher = sinon.stub().resolves(new Response(png));
    assert.match(
      await personalRoleIcon(attachment, fetcher),
      /^data:image\/png;base64,/,
    );
    assert.equal(fetcher.firstCall.args[1].redirect, 'error');
    for (const url of [
      'https://example.com/image.png',
      'http://cdn.discordapp.com/attachments/x',
      'https://cdn.discordapp.com.evil.example/attachments/x',
    ])
      await rejected(
        personalRoleIcon({ ...attachment, url }, fetcher),
        'PERSONAL_ROLE_ICON',
      );
    assert.equal(fetcher.callCount, 1);
    await rejected(
      personalRoleIcon(attachment, async () => new Response('not an image')),
      'PERSONAL_ROLE_ICON',
    );
    await rejected(
      personalRoleIcon(
        attachment,
        async () => new Response(Buffer.alloc(262145)),
      ),
      'PERSONAL_ROLE_ICON',
    );
  });
});
