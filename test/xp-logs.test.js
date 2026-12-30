import { expect } from 'chai';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import sinon from 'sinon';
import { XpStore } from '../src/xp-store.js';
import { withReplayFixture } from './santa-replay-fixture.js';
import { XpEconomy } from '../src/xp-economy.js';
import {
  XpLogs,
  withXpLogSource,
  setXpLogSourceVisibility,
  captureXpLogMessage,
} from '../src/xp-logs.js';
import { handleXpInteraction } from '../src/xp-bot.js';
import {
  XP_OWNER_ID,
  defaultXpSettings,
  validateXpSettings,
} from '../src/xp-settings.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { XpError } from '../src/xp-errors.js';
import { XpSantaGame, SANTA_REWARD_ROLE_ID } from '../src/xp-santa.js';
import { EmbedBuilder, escapeMarkdown, MessageFlagsBitField } from 'discord.js';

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
    store.database
      .prepare(
        'INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)',
      )
      .run(guildId, alice);
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('defaults log types to off, validates only nullable snowflakes and checks channel access before saving', async () => {
    const current = defaultXpSettings('logs');
    expect(current).to.deep.equal({
      purchase: null,
      raffle: null,
      gift: null,
      xp: null,
      forum: null,
      quiz: null,
      personalRolePurchase: null,
      personalRoleManage: null,
    });
    for (const patch of [
      { gift: '' },
      { xp: 123 },
      { purchase: false },
      { raffle: 'not-a-channel' },
      { quiz: false },
      { personalRolePurchase: false },
      { personalRoleManage: 'not-a-channel' },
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
      quiz: channelId,
    });
    const before = store.settings(guildId, 'logs');
    let error;
    try {
      await configure({ quiz: roleId });
    } catch (caught) {
      error = caught;
    }
    expect(error.code).to.equal('LOG_CHANNEL');
    expect(store.settings(guildId, 'logs')).to.deep.equal(before);
  });

  it('fills missing destinations for legacy settings and preserves configured personal role channels on partial saves', async () => {
    store.database
      .prepare(
        `INSERT INTO xp_settings(guild_id,section,version,value_json,updated_at,updated_by)
         VALUES (?,'logs',1,?,0,?)`,
      )
      .run(guildId, JSON.stringify({ purchase: channelId }), XP_OWNER_ID);
    const value = store.settings(guildId, 'logs').value;
    expect(value.personalRolePurchase).to.equal(null);
    expect(value.personalRoleManage).to.equal(null);
    expect(value.purchase).to.equal(channelId);
    await configure({
      personalRolePurchase: channelId,
      personalRoleManage: channelId,
    });
    await configure({ purchase: null });
    expect(store.settings(guildId, 'logs').value).to.include({
      purchase: null,
      personalRolePurchase: channelId,
      personalRoleManage: channelId,
    });
    expect(records()).to.deep.equal([]);
  });

  it('logs first Santa and quiz rewards through the same channel without duplicates or notifications on later wins', async () => {
    await configure({ quiz: channelId });
    const game = withReplayFixture(
      new XpSantaGame({
        store,
        clock: () => now,
        logs: economy.logs,
      }),
    );
    game.start(guildId, alice, 'failure');
    game.finish(guildId, alice, 'failure', 0);
    expect(records()).to.have.length(0);
    game.start(guildId, alice, 'first-success');
    now += 120000;
    game.finish(guildId, alice, 'first-success', 120000);
    game.finish(guildId, alice, 'first-success', 120000);
    game.start(guildId, alice, 'later-success');
    now += 120000;
    game.finish(guildId, alice, 'later-success', 120000);
    expect(records()).to.have.length(1);
    expect(records()[0]).to.include({
      kind: 'quiz',
      event_key: `santa:${alice}`,
      channel_id: channelId,
    });
    await economy.execute('settings.update', XP_OWNER_ID, {
      section: 'quiz',
      version: store.settings(guildId, 'quiz').version,
      patch: {
        enabled: true,
        rewardXp: 50,
        rewardRoleIds: [],
        questions: [{ prompt: 'Question', answer: 'answer', hint: '' }],
        ending: { content: 'Done' },
      },
    });
    const quiz = economy.quiz.start(alice, 'quiz-success');
    economy.quiz.submit(quiz.id, alice, 0, 'answer');
    expect(records()).to.have.length(2);
    await economy.logs.tick();
    await economy.logs.tick();
    expect(deliveries).to.have.length(2);
    expect(deliveries.every(({ id }) => id === channelId)).to.equal(true);
    const santa = deliveries.find(
      ({ body }) => body.embeds[0].title === '산타 미니게임 성공 보상',
    ).body;
    expect(santa.embeds[0].description)
      .to.include(`<@${alice}>`)
      .and.include('1,225 xp')
      .and.include(`<@&${SANTA_REWARD_ROLE_ID}>`)
      .and.include('도전 횟수')
      .and.include('대기열');
    expect(santa.embeds[0].description).to.match(/도전 횟수[^0-9]*2/);
    expect(santa.allowed_mentions).to.deep.equal({
      parse: [],
      replied_user: false,
    });
    expect(
      deliveries.some(({ body }) => body.embeds[0].title === '퀴즈 완수'),
    ).to.equal(true);
    expect(store.member(guildId, alice).xp_milli).to.equal(11275000);
  });

  it('does not replay old Santa reward logs when its shared channel is enabled later', async () => {
    const game = withReplayFixture(
      new XpSantaGame({
        store,
        clock: () => now,
        logs: economy.logs,
      }),
    );
    game.start(guildId, alice, 'old-success');
    now += 120000;
    game.finish(guildId, alice, 'old-success', 120000);
    await configure({ quiz: channelId });
    game.finish(guildId, alice, 'old-success', 120000);
    game.start(guildId, alice, 'later-success');
    now += 120000;
    game.finish(guildId, alice, 'later-success', 120000);
    expect(records()).to.have.length(0);
    expect(economy.quiz.rewards().items[0]).to.include({
      kind: 'santa',
      userId: alice,
      amountXp: 1225,
      attempts: 2,
    });
  });

  it('rolls back the Santa payout and queued role when logging fails, then safely retries once', async () => {
    await configure({ quiz: channelId });
    const game = withReplayFixture(
      new XpSantaGame({
        store,
        clock: () => now,
        logs: economy.logs,
      }),
    );
    game.start(guildId, alice, 'retry');
    now += 120000;
    const balance = store.member(guildId, alice).xp_milli;
    store.database.exec(`CREATE TRIGGER fail_santa_log
      BEFORE INSERT ON xp_log_deliveries WHEN NEW.event_key='santa:${alice}'
      BEGIN SELECT RAISE(ABORT,'Santa log failure'); END;`);
    expect(() => game.finish(guildId, alice, 'retry', 120000)).to.throw(
      'Santa log failure',
    );
    expect(store.member(guildId, alice).xp_milli).to.equal(balance);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_rewards').get()
        .n,
    ).to.equal(0);
    expect(
      store.database
        .prepare("SELECT COUNT(*) AS n FROM xp_jobs WHERE kind='levelrole'")
        .get().n,
    ).to.equal(0);
    expect(game.rankings(guildId, alice).own).to.equal(null);
    store.database.exec('DROP TRIGGER fail_santa_log');
    expect(game.finish(guildId, alice, 'retry', 120000).reward.state).to.equal(
      'awarded',
    );
    game.finish(guildId, alice, 'retry', 120000);
    expect(records()).to.have.length(1);
    expect(store.member(guildId, alice).xp_milli).to.equal(balance + 1225000);
  });

  it('backfills quiz logging without overwriting existing channel selections or versions', async () => {
    await configure({ gift: channelId });
    const current = store.settings(guildId, 'logs');
    const { quiz, ...legacy } = current.value;
    expect(quiz).to.equal(null);
    store.database
      .prepare(
        'UPDATE xp_settings SET value_json=? WHERE guild_id=? AND section=?',
      )
      .run(JSON.stringify(legacy), guildId, 'logs');
    expect(store.settings(guildId, 'logs')).to.deep.equal(current);
    await configure({ quiz: channelId });
    expect(store.settings(guildId, 'logs').value).to.deep.equal({
      ...current.value,
      quiz: channelId,
    });
  });

  it('records gifts and adjustments atomically once, includes amounts/fee/reason and emits one summary for role adjustments', async () => {
    await configure({ gift: channelId, xp: channelId });
    const input = { userId: bob, amount: 100, key: 'gift-once' };
    await economy.execute('gift.send', alice, input);
    await economy.execute('gift.send', alice, input);
    expect(records()).to.have.length(1);
    const gift = JSON.parse(records()[0].payload_json);
    expect(gift.embeds[0].fields).to.equal(undefined);
    for (const amount of ['100 xp', '15 xp', '85 xp'])
      expect(gift.embeds[0].description).to.include(amount);
    expect(gift.embeds[0].description.split('\n')).to.have.length(3);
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
      JSON.parse(records()[2].payload_json).embeds[0].description,
    ).to.include('**대상 회원 수:** 2');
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
      '🛍️ 역할 구매 완료',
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
      '↩️ 역할 구매 경험치 반환',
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
      '↩️ 역할 구매 경험치 반환',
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
    await withXpLogSource({ guildId, channelId }, async () => {
      setXpLogSourceVisibility(true);
      await economy.raffles.finish(row.id);
      captureXpLogMessage({
        id: '999999999999999999',
        guildId,
        channelId,
        flags: 64,
      });
    });
    await economy.raffles.finish(row.id);
    expect(records()).to.have.length(1);
    const result = JSON.parse(records()[0].payload_json);
    expect(result.embeds[0].title).to.equal('🎉 경험치 추첨 결과');
    expect(result.embeds[0].description).to.include(
      `https://discord.com/channels/${guildId}/${channelId}/777777777777777777`,
    );
    expect(result.embeds[0].description).not.to.include('/999999999999999999)');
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
      '🚫 경험치 추첨 취소',
    );
    expect(
      JSON.parse(records()[1].payload_json).embeds[0].description,
    ).to.include('/777777777777777777)');
  });

  it('uses four distinct kind colors and six event icons while compacting five details into three rows', async () => {
    await configure({
      purchase: channelId,
      raffle: channelId,
      gift: channelId,
      xp: channelId,
    });
    const cases = [
      ['purchase', 'purchase', '🛍️ 역할 구매 완료', 0x24805a],
      ['purchase', 'refund', '↩️ 역할 구매 경험치 반환', 0x24805a],
      ['raffle', 'raffle', '🎉 경험치 추첨 결과', 0x9b59b6],
      ['raffle', 'cancelled', '🚫 경험치 추첨 취소', 0x9b59b6],
      ['gift', 'gift', '🎁 경험치 선물', 0x3498db],
      ['xp', 'xp', '🛠️ 관리자 경험치 조정', 0xf1c40f],
    ];
    for (const [kind, event, title, color] of cases) {
      economy.logs.enqueue(kind, `style:${event}`, event, {
        actorId: alice,
        userId: bob,
        amountXp: 100,
        feeXp: 15,
        receivedXp: 85,
        privateValue: 'must-not-appear',
      });
      const payload = JSON.parse(records().at(-1).payload_json);
      const embed = payload.embeds[0];
      expect(embed.title).to.equal(title);
      expect(embed.color).to.equal(color);
      expect(embed.fields).to.equal(undefined);
      expect(embed.description.split('\n')).to.have.length(3);
      for (const detail of [
        `**실행자:** <@${alice}>`,
        `**대상 회원:** <@${bob}>`,
        '**경험치:** 100 xp',
        '**차감분:** 15 xp',
        '**전달된 경험치:** 85 xp',
      ])
        expect(embed.description).to.include(detail);
      expect(embed.description).not.to.include('must-not-appear');
      expect(embed.timestamp).to.equal(new Date(now).toISOString());
      expect(payload.allowed_mentions).to.deep.equal({
        parse: [],
        replied_user: false,
      });
      expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
    }
    expect(
      new Set(
        records().map((row) => JSON.parse(row.payload_json).embeds[0].color),
      ).size,
    ).to.equal(4);
  });

  it('preserves escaped multiline reasons and surrogate-safe field limits', async () => {
    await configure({ xp: channelId });
    const reason = `**시험** @everyone\n${'😀'.repeat(700)}`;
    economy.logs.enqueue('xp', 'multiline', 'xp', { actorId: alice, reason });
    const payload = JSON.parse(records()[0].payload_json);
    const expected = escapeMarkdown(reason)
      .slice(0, 1024)
      .replace(/[\uD800-\uDBFF]$/, '');
    expect(payload.embeds[0].description).to.include(`**사유:** ${expected}`);
    expect(payload.embeds[0].description).to.include(`**실행자:** <@${alice}>`);
    expect(() => new EmbedBuilder(payload.embeds[0]).toJSON()).not.to.throw();
  });

  it('keeps the existing fields when compact details exceed the description limit', async () => {
    await configure({ purchase: channelId });
    economy.logs.enqueue('purchase', 'long-details', 'refund', {
      title: 'x'.repeat(1200),
      reason: 'y'.repeat(1200),
      orderId: 'z'.repeat(1200),
      raffleId: 'q'.repeat(1200),
    });
    const embed = JSON.parse(records()[0].payload_json).embeds[0];
    expect(embed.description).to.equal(undefined);
    expect(embed.fields).to.have.length(4);
    expect(embed.fields.every((field) => field.value.length === 1024)).to.equal(
      true,
    );
    expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
  });

  it('waits for the existing public response, adds its link and preserves gift idempotency', async () => {
    await configure({ gift: channelId });
    const id = '888888888888888888';
    const responseId = '999999999999999999';
    const interaction = { id, guildId, channelId };
    const input = { userId: bob, amount: 100, key: id };
    await withXpLogSource(interaction, async () => {
      setXpLogSourceVisibility(false);
      await economy.execute('gift.send', alice, input);
      await economy.execute('gift.send', alice, input);
      await economy.logs.tick();
      expect(deliveries).to.have.length(0);
      expect(records()).to.have.length(1);
      captureXpLogMessage({ id: responseId, guildId, channelId, flags: 0 });
    });
    const body = JSON.parse(records()[0].payload_json);
    expect(body.embeds[0].description).to.include(
      `**원본 메시지:** [메시지로 이동](https://discord.com/channels/${guildId}/${channelId}/${responseId})`,
    );
    for (const amount of ['100 xp', '15 xp', '85 xp'])
      expect(body.embeds[0].description).to.include(amount);
    expect(body.embeds[0].description.split('\n')).to.have.length(4);
    await economy.logs.tick();
    expect(deliveries).to.have.length(1);
    expect(deliveries[0].body).to.deep.equal(body);
    expect(deliveries[0].body.allowed_mentions.parse).to.deep.equal([]);
    expect(() => new EmbedBuilder(body.embeds[0]).toJSON()).not.to.throw();
  });

  it('captures the actual final public gift response through the Discord handler', async () => {
    await configure({ gift: channelId });
    const responseId = '999999999999999999';
    const interaction = {
      id: '888888888888888888',
      guildId,
      channelId,
      user: { id: alice },
      commandName: '경험치선물',
      deferred: true,
      ephemeral: false,
      isChatInputCommand: () => true,
      options: { getUser: () => ({ id: bob }), get: () => ({ value: '100' }) },
      editReply: async () => ({ id: responseId, guildId, channelId, flags: 0 }),
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    expect(records()).to.have.length(1);
    expect(
      JSON.parse(records()[0].payload_json).embeds[0].description,
    ).to.include(`/${responseId})`);
    await economy.logs.tick();
    expect(deliveries).to.have.length(1);
  });

  it('never links ephemeral replies even when a message ID is returned', async () => {
    await configure({ gift: channelId, purchase: channelId });
    for (const [index, [privateReply, flags]] of [
      [true, 0],
      [false, 64],
      [false, new MessageFlagsBitField(64)],
    ].entries()) {
      await withXpLogSource({ guildId, channelId }, async () => {
        setXpLogSourceVisibility(privateReply);
        economy.logs.enqueue('purchase', `private:${index}`, 'purchase', {
          userId: alice,
          amountXp: 100,
        });
        captureXpLogMessage({
          id: '999999999999999999',
          guildId,
          channelId,
          flags,
        });
      });
    }
    const interaction = {
      id: '888888888888888888',
      guildId,
      channelId,
      user: { id: alice },
      commandName: '경험치선물',
      deferred: true,
      ephemeral: true,
      isChatInputCommand: () => true,
      options: { getUser: () => ({ id: bob }), get: () => ({ value: '100' }) },
      editReply: async () => ({
        id: '999999999999999999',
        guildId,
        channelId,
        flags: 64,
      }),
    };
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => false,
      economy,
    );
    for (const row of records()) {
      expect(row.next_attempt_at).to.be.at.most(now);
      expect(row.payload_json).not.to.include('discord.com/channels');
      expect(row.payload_json).not.to.include('999999999999999999');
    }
  });

  it('falls back to the message ID without inventing an unavailable channel link', async () => {
    await configure({ gift: channelId });
    await withXpLogSource({ guildId }, async () => {
      setXpLogSourceVisibility(false);
      economy.logs.enqueue('gift', 'id-only', 'gift', { actorId: alice });
      captureXpLogMessage({ id: '999999999999999999' });
    });
    expect(
      JSON.parse(records()[0].payload_json).embeds[0].description,
    ).to.include('**메시지 번호:** `999999999999999999`');
    expect(records()[0].payload_json).not.to.include('discord.com/channels');
  });

  it('keeps concurrent response links isolated and leaves non-Discord actions without a source', async () => {
    await configure({ gift: channelId });
    await Promise.all(
      ['888888888888888888', '999999999999999999'].map(async (id) => {
        await withXpLogSource({ guildId, channelId }, async () => {
          setXpLogSourceVisibility(false);
          economy.logs.enqueue('gift', `concurrent:${id}`, 'gift', {
            actorId: alice,
          });
          await Promise.resolve();
          captureXpLogMessage({ id, guildId, channelId, flags: 0 });
        });

        it('does not attach a rolled-back request to a reused log row ID', async () => {
          await configure({ gift: channelId });
          let release;
          const gate = new Promise((resolve) => {
            release = resolve;
          });
          const first = withXpLogSource({ guildId, channelId }, async () => {
            setXpLogSourceVisibility(false);
            expect(() =>
              store.transaction(() => {
                economy.logs.enqueue('gift', 'reused', 'gift', {
                  actorId: alice,
                });
                throw new Error('rollback');
              }),
            ).to.throw('rollback');
            await gate;
            captureXpLogMessage({
              id: '888888888888888888',
              guildId,
              channelId,
              flags: 0,
            });
          });
          await withXpLogSource({ guildId, channelId }, async () => {
            setXpLogSourceVisibility(false);
            economy.logs.enqueue('gift', 'reused', 'gift', { actorId: alice });
            captureXpLogMessage({
              id: '999999999999999999',
              guildId,
              channelId,
              flags: 0,
            });
          });
          release();
          await first;
          expect(records()).to.have.length(1);
          expect(records()[0].payload_json).to.include('/999999999999999999)');
          expect(records()[0].payload_json).not.to.include(
            '888888888888888888',
          );
        });

        it('bounds the source wait to 30 seconds and never exposes internal metadata or rewrites delivered logs', async () => {
          await configure({ gift: channelId });
          let release;
          const gate = new Promise((resolve) => {
            release = resolve;
          });
          const pending = withXpLogSource({ guildId, channelId }, async () => {
            setXpLogSourceVisibility(false);
            economy.logs.enqueue('gift', 'bounded-source', 'gift', {
              actorId: alice,
            });
            await gate;
            captureXpLogMessage({
              id: '999999999999999999',
              guildId,
              channelId,
              flags: 0,
            });
          });
          const restarted = new XpLogs(store, {
            guildId,
            discord,
            clock: () => now,
          });
          now += 29999;
          await restarted.tick();
          expect(deliveries).to.have.length(0);
          now += 1;
          await restarted.tick();
          expect(deliveries).to.have.length(1);
          expect(deliveries[0].body).not.to.have.property('_source');
          release();
          await pending;
          await restarted.tick();
          expect(deliveries).to.have.length(1);
          expect(deliveries[0].body.embeds[0].description).not.to.include(
            '원본 메시지',
          );
        });
      }),
    );
    for (const row of records()) {
      const id = row.event_key.split(':')[1];
      const description = JSON.parse(row.payload_json).embeds[0].description;
      expect(description).to.include(`/${id})`);
      expect(description.match(/discord\.com\/channels/g)).to.have.length(1);
    }
    economy.logs.enqueue('gift', 'no-discord', 'gift', { actorId: alice });
    expect(records().at(-1).payload_json).not.to.include('원본 메시지');
  });

  it('releases logs after failed or missing replies and diagnoses source-write failures without repeating transactions', async () => {
    await configure({ gift: channelId });
    await withXpLogSource({ guildId, channelId }, async () => {
      setXpLogSourceVisibility(false);
      economy.logs.enqueue('gift', 'missing-response', 'gift', {
        actorId: alice,
      });
    });
    await economy.logs.tick();
    expect(deliveries).to.have.length(1);
    store.database.exec(
      "CREATE TRIGGER fail_source BEFORE UPDATE OF payload_json ON xp_log_deliveries BEGIN SELECT RAISE(ABORT, 'source write failed'); END;",
    );
    await withXpLogSource({ guildId, channelId }, async () => {
      setXpLogSourceVisibility(false);
      await economy.execute('gift.send', alice, {
        userId: bob,
        amount: 100,
        key: 'source-failure',
      });
      captureXpLogMessage({
        id: '999999999999999999',
        guildId,
        channelId,
        flags: 0,
      });
    });
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE json_extract(details_json,'$.code') = 'LOG_SOURCE_UPDATE_FAILED'",
        )
        .get().n,
    ).to.equal(1);
    const before = store.profile(guildId, alice).xp;
    now += 30000;
    await economy.logs.tick();
    expect(deliveries).to.have.length(2);
    expect(store.profile(guildId, alice).xp).to.equal(before);
    expect(records().at(-1).delivered_at).not.to.equal(null);
  });

  it('preserves retry backoff and retains the source link after a worker restart', async () => {
    await configure({ gift: channelId });
    await withXpLogSource({ guildId, channelId }, async () => {
      setXpLogSourceVisibility(false);
      economy.logs.enqueue('gift', 'linked-retry', 'gift', { actorId: alice });
      captureXpLogMessage({
        id: '999999999999999999',
        guildId,
        channelId,
        flags: 0,
      });
    });
    discord.logMessage = async () => {
      throw new XpError('LOG_CHANNEL');
    };
    await economy.logs.tick();
    expect(records()[0].next_attempt_at).to.equal(now + 5000);
    await economy.close();
    store.close();
    store = new XpStore(filename);
    discord.logMessage = async (id, body) => {
      deliveries.push({ id, body });
      return { id: '666666666666666666' };
    };
    economy = new XpEconomy(store, { guildId, discord, clock: () => now });
    await economy.logs.tick();
    expect(deliveries).to.have.length(0);
    now += 5000;
    await economy.logs.tick();
    expect(deliveries).to.have.length(1);
    expect(deliveries[0].body.embeds[0].description).to.include(
      '/999999999999999999)',
    );
  });

  it('keeps Discord limits when the existing description is full', async () => {
    await configure({ gift: channelId });
    await withXpLogSource({ guildId, channelId }, async () => {
      setXpLogSourceVisibility(false);
      economy.logs.enqueue('gift', 'full-description', 'gift', {
        actorId: alice,
      });
      const row = records()[0];
      const body = JSON.parse(row.payload_json);
      body.embeds[0].description = 'x'.repeat(4096);
      store.database
        .prepare('UPDATE xp_log_deliveries SET payload_json = ? WHERE id = ?')
        .run(JSON.stringify(body), row.id);
      captureXpLogMessage({
        id: '999999999999999999',
        guildId,
        channelId,
        flags: 0,
      });
    });
    const embed = JSON.parse(records()[0].payload_json).embeds[0];
    expect(embed.description).to.have.length(4096);
    expect(embed.fields[0].value).to.include('/999999999999999999)');
    expect(() => new EmbedBuilder(embed).toJSON()).not.to.throw();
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
    ).to.equal(32);
    expect(snapshot()).to.deep.equal(before);
    expect(records()).to.have.length(0);
  });
});
