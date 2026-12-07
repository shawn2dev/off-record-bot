import { expect } from 'chai';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XpLogs } from '../src/xp-logs.js';
import {
  XP_OWNER_ID,
  defaultXpSettings,
  validateXpSettings,
} from '../src/xp-settings.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { XpError } from '../src/xp-errors.js';

const guildId = '111111111111111111';
const alice = '222222222222222222';
const bob = '333333333333333333';
const roleId = '444444444444444444';
const channelId = '555555555555555555';

describe('Durable configured Discord logs', () => {
  let store, economy, members, discord, deliveries, now, directory, filename;
  const records = () =>
    store.database.prepare('SELECT * FROM xp_log_deliveries ORDER BY id').all();
  const credit = (id) =>
    store.transaction(() =>
      store.applyXp(guildId, id, 10000000, {
        kind: 'adjust',
        key: `seed:${id}`,
        timestamp: now,
      }),
    );
  const configure = (patch) =>
    economy.execute('settings.update', XP_OWNER_ID, {
      section: 'logs',
      version: store.settings(guildId, 'logs').version,
      patch,
    });
  beforeEach(() => {
    directory = `/tmp/off-record-logs-${randomUUID()}`;
    mkdirSync(directory, { mode: 0o700 });
    filename = `${directory}/xp.sqlite`;
    store = new XpStore(filename);
    now = 100000;
    members = new Map(
      [XP_OWNER_ID, alice, bob].map((id) => [
        id,
        {
          userId: id,
          joinedAt: 1,
          roleIds: [],
          bot: false,
          displayName: '회원',
        },
      ]),
    );
    for (const id of members.keys()) {
      store.activate(guildId, id, now, 1);
      credit(id);
    }
    deliveries = [];
    discord = {
      member: async (id) => structuredClone(members.get(id)),
      members: async () =>
        [...members.values()].map((member) => structuredClone(member)),
      roles: async () => [
        { id: roleId, name: '역할', position: 1, manageable: true },
      ],
      logChannel: async (id) => {
        if (id !== channelId) throw new XpError('LOG_CHANNEL');
      },
      logMessage: async (id, body, nonce) => {
        deliveries.push({ id, body, nonce });
        return { id: '666666666666666666' };
      },
      addRole: async (id, role) => members.get(id).roleIds.push(role),
      raffleChannel: async () => {},
      raffleMessage: async () => ({ id: '777777777777777777' }),
    };
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      rng: () => 0,
    });
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('defaults all four log types to off, validates only nullable snowflakes and checks channel access before saving', async () => {
    const current = defaultXpSettings('logs');
    expect(current).to.deep.equal({
      purchase: null,
      raffle: null,
      gift: null,
      xp: null,
    });
    for (const patch of [
      { gift: '' },
      { xp: 123 },
      { purchase: false },
      { raffle: 'not-a-channel' },
      { unknown: null },
    ]) {
      expect(() => validateXpSettings('logs', patch, current)).to.throw(
        'INVALID_SETTINGS',
      );
    }
    await economy.execute('gift.send', alice, {
      userId: bob,
      amount: 100,
      key: 'disabled',
    });
    expect(records()).to.deep.equal([]);
    await configure({
      purchase: channelId,
      raffle: channelId,
      gift: channelId,
      xp: channelId,
    });
    const before = store.settings(guildId, 'logs');
    let error;
    try {
      await configure({ purchase: roleId });
    } catch (caught) {
      error = caught;
    }
    expect(error.code).to.equal('LOG_CHANNEL');
    expect(store.settings(guildId, 'logs')).to.deep.equal(before);
  });

  it('records gifts and adjustments atomically once, includes amounts/fee/reason and emits one summary for role adjustments', async () => {
    await configure({ gift: channelId, xp: channelId });
    const input = { userId: bob, amount: 100, key: 'gift-once' };
    await economy.execute('gift.send', alice, input);
    await economy.execute('gift.send', alice, input);
    expect(records()).to.have.length(1);
    const gift = JSON.parse(records()[0].payload_json);
    expect(
      gift.embeds[0].fields.map((field) => field.value),
    ).to.include.members(['100 xp', '15 xp', '85 xp']);
    await economy.execute('xp.adjust', XP_OWNER_ID, {
      userId: alice,
      amount: 200,
      operation: 'set',
      reason: '@everyone <script>시험</script>',
      key: 'adjust',
    });
    members.get(alice).roleIds.push(roleId);
    members.get(bob).roleIds.push(roleId);
    const batch = {
      roleId,
      amount: 10,
      operation: 'remove',
      reason: '역할 조정',
      key: 'batch',
    };
    const preview = await economy.execute(
      'xp.adjustRole.preview',
      XP_OWNER_ID,
      batch,
    );
    await economy.execute('xp.adjustRole', XP_OWNER_ID, {
      ...batch,
      targetHash: preview.targetHash,
    });
    expect(records().map((row) => row.kind)).to.deep.equal([
      'gift',
      'xp',
      'xp',
    ]);
    expect(
      JSON.parse(records()[2].payload_json).embeds[0].fields.some(
        (field) => field.name === '대상 회원 수' && field.value === '2',
      ),
    ).to.equal(true);
    for (const row of records())
      expect(JSON.parse(row.payload_json).allowed_mentions).to.deep.equal({
        parse: [],
        replied_user: false,
      });
    const before = store.profile(guildId, alice).xp;
    store.database.exec(
      "CREATE TRIGGER fail_log BEFORE INSERT ON xp_log_deliveries BEGIN SELECT RAISE(ABORT, 'log failure'); END;",
    );
    try {
      await economy.execute('gift.send', alice, {
        userId: bob,
        amount: 10,
        key: 'rollback',
      });
      throw new Error('Expected transaction to fail');
    } catch (error) {
      expect(error.message).to.equal('log failure');
    }
    expect(store.profile(guildId, alice).xp).to.equal(before);
    expect(records()).to.have.length(3);
  });

  it('logs only completed/refunded purchases, not pending/review requests, and deduplicates terminal updates', async () => {
    await configure({ purchase: channelId });
    const { product } = await economy.execute('products.save', XP_OWNER_ID, {
      version: 0,
      product: {
        title: '상품',
        description: '설명',
        roleId,
        priceXp: 100,
        enabled: true,
        sortOrder: 0,
        categoryId: 'default',
      },
    });
    const input = {
      productId: product.id,
      version: product.version,
      key: 'buy',
    };
    const result = await economy.execute('purchase', alice, input);
    expect(result.order.state).to.equal('completed');
    await economy.execute('purchase', alice, input);
    expect(records()).to.have.length(1);
    expect(JSON.parse(records()[0].payload_json).embeds[0].title).to.equal(
      '역할 구매 완료',
    );
    const order = store.database
      .prepare('SELECT * FROM xp_orders WHERE id=?')
      .get(result.order.id);
    store.transaction(() => economy.completeOrder(order));
    expect(records()).to.have.length(1);
    store.transaction(() =>
      economy.refundOrder(order, XP_OWNER_ID, 'INVALID_MEMBER'),
    );
    store.transaction(() =>
      economy.refundOrder(order, XP_OWNER_ID, 'INVALID_MEMBER'),
    );
    expect(records()).to.have.length(2);
    expect(JSON.parse(records()[1].payload_json).embeds[0].title).to.equal(
      '역할 구매 경험치 반환',
    );
  });

  it('does not log pending or review purchases and logs an automatic final refund without a completed log', async () => {
    await configure({ purchase: channelId });
    const { product } = await economy.execute('products.save', XP_OWNER_ID, {
      version: 0,
      product: {
        title: '상품',
        description: '',
        roleId,
        priceXp: 100,
        enabled: true,
        sortOrder: 0,
        categoryId: 'default',
      },
    });
    discord.addRole = async () => {
      throw new Error('Temporary Discord error');
    };
    const result = await economy.execute('purchase', alice, {
      productId: product.id,
      version: 1,
      key: 'pending',
    });
    expect(result.order.state).to.equal('pending');
    expect(records()).to.have.length(0);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      now += 10000;
      await economy.processOrder(result.order.id);
    }
    expect(economy.order(result.order.id).state).to.equal('review');
    expect(records()).to.have.length(0);
    discord.addRole = async () => {
      throw Object.assign(new Error('Forbidden'), { code: 50013 });
    };
    await economy.execute('order.review', XP_OWNER_ID, {
      id: result.order.id,
      action: 'retry',
      key: 'retry',
    });
    expect(economy.order(result.order.id).state).to.equal('refunded');
    expect(records()).to.have.length(1);
    expect(JSON.parse(records()[0].payload_json).embeds[0].title).to.equal(
      '역할 구매 경험치 반환',
    );
  });

  it('logs raffle results and cancellations once without start/join logs', async () => {
    await configure({ raffle: channelId });
    const row = await economy.execute('raffle.start', alice, {
      amount: 100,
      minutes: 5,
      useButton: false,
      deductXp: true,
      channelId,
      key: 'raffle',
    });
    expect(records()).to.have.length(0);
    await economy.raffles.finish(row.id);
    await economy.raffles.finish(row.id);
    expect(records()).to.have.length(1);
    const result = JSON.parse(records()[0].payload_json);
    expect(result.embeds[0].title).to.equal('경험치 추첨 결과');
    const second = await economy.execute('raffle.start', alice, {
      amount: 100,
      minutes: 5,
      useButton: false,
      deductXp: true,
      channelId,
      key: 'cancel',
    });
    discord.members = async () => [];
    await economy.raffles.finish(second.id);
    expect(records()).to.have.length(2);
    expect(JSON.parse(records()[1].payload_json).embeds[0].title).to.equal(
      '경험치 추첨 취소',
    );
  });

  it('persists failed deliveries across restarts, retains original channel, retries without repeating XP, and supports disabled nickname workers', async () => {
    await configure({ gift: channelId });
    await economy.execute('gift.send', alice, {
      userId: bob,
      amount: 100,
      key: 'gift',
    });
    const before = store.profile(guildId, alice).xp;
    const errorLog = sinon.stub(console, 'error');
    discord.logMessage = async () => {
      throw new XpError('LOG_CHANNEL');
    };
    try {
      await economy.logs.tick();
      expect(
        economy.logs.status().find((item) => item.kind === 'gift'),
      ).to.include({ pending: 1, failed: 1 });
      expect(records()[0]).to.include({
        attempts: 1,
        error_code: 'LOG_CHANNEL',
        channel_id: channelId,
      });
      await configure({ gift: null });
      await economy.close();
      store.close();
      store = new XpStore(filename);
      discord.logMessage = async (id, body, nonce) => {
        deliveries.push({ id, body, nonce });
        return { id: '666666666666666666' };
      };
      economy = new XpEconomy(store, {
        guildId,
        discord,
        clock: () => now,
        nicknamePaused: true,
      });
      await economy.tick();
      expect(deliveries).to.have.length(0);
      now += 5000;
      await Promise.all([economy.tick(), economy.tick()]);
      expect(deliveries).to.have.length(1);
      expect(deliveries[0]).to.include({
        id: channelId,
        nonce: `xl${records()[0].id}`,
      });
      await economy.tick();
      expect(deliveries).to.have.length(1);
      expect(store.profile(guildId, alice).xp).to.equal(before);
      expect(
        economy.logs.status().find((item) => item.kind === 'gift'),
      ).to.include({ pending: 0, failed: 0 });
    } finally {
      errorLog.restore();
    }
  });

  it('keeps another guild queue isolated and never dispatches an unavailable worker', async () => {
    await configure({ gift: channelId });
    await economy.execute('gift.send', alice, {
      userId: bob,
      amount: 100,
      key: 'gift',
    });
    const other = new XpLogs(store, {
      guildId: bob,
      discord,
      clock: () => now,
    });
    await other.tick();
    expect(other.status().every((item) => item.pending === 0)).to.equal(true);
    economy.isAvailable = () => false;
    await economy.tick();
    expect(deliveries).to.have.length(0);
  });

  it('upgrades schema8 without changing any existing table, rolls back late errors and is repeatable', () => {
    store.database.exec(
      'DROP TABLE xp_pvp_matches; DROP TABLE xp_log_deliveries; PRAGMA user_version=8;',
    );
    const tables = store.database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all();
    const snapshot = () =>
      tables.map(({ name }) =>
        store.database.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
      );
    const before = snapshot();
    store.database.exec(
      'CREATE INDEX xp_log_pending ON xp_members (guild_id);',
    );
    expect(() => migrateXpDatabase(store.database)).to.throw('already exists');
    expect(
      store.database.prepare('PRAGMA user_version').get().user_version,
    ).to.equal(8);
    expect(snapshot()).to.deep.equal(before);
    expect(
      store.database
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='xp_log_deliveries'",
        )
        .get(),
    ).to.equal(undefined);
    store.database.exec('DROP INDEX xp_log_pending;');
    migrateXpDatabase(store.database);
    migrateXpDatabase(store.database);
    expect(
      store.database.prepare('PRAGMA user_version').get().user_version,
    ).to.equal(11);
    expect(snapshot()).to.deep.equal(before);
    expect(records()).to.have.length(0);
  });
});
