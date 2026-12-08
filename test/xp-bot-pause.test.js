import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XpApi } from '../src/xp-api.js';
import { xpApiError } from '../src/xp-api-errors.js';
import { XpError } from '../src/xp-errors.js';
import { validateXpSettings, XP_OWNER_ID } from '../src/xp-settings.js';
import { verifyXpLedger } from '../src/xp-api-maintenance.js';

const GUILD = '111111111111111111';
const ALICE = '222222222222222222';
const BOB = '333333333333333333';
const ROLE = '444444444444444444';
const CHANNEL = '555555555555555555';
const OWNER = XP_OWNER_ID;
const rejects = (promise, code) => assert.rejects(promise, { message: code });
const barrier = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('Persistent owner-controlled bot pause', () => {
  let directory, filename, store, economy, now, discord, members;
  const balance = (id) => store.profile(GUILD, id).xp;
  const state = () => economy.botControl.status();
  const toggle = (paused, actor = OWNER, version = state().version) =>
    economy.botControl.change(actor, { paused, version });
  const adjust = (userId, amount = 10000, actor = OWNER) =>
    economy.execute('xp.adjust', actor, {
      userId,
      operation: 'add',
      amount,
      reason: '시험 지급',
      key: randomUUID(),
    });
  const makeEconomy = () =>
    new XpEconomy(store, {
      guildId: GUILD,
      discord,
      clock: () => now,
      rng: () => 0,
    });
  const raffle = (actor = ALICE, patch = {}) =>
    economy.execute('raffle.start', actor, {
      amount: 100,
      channelId: CHANNEL,
      key: randomUUID(),
      ...patch,
    });
  const purchase = async (id = ALICE) => {
    const saved = await economy.execute('products.save', OWNER, {
      version: 0,
      product: {
        title: '역할',
        description: '상품 설명',
        roleId: ROLE,
        priceXp: 100,
        enabled: true,
        sortOrder: 0,
        categoryId: 'default',
      },
    });
    return economy.execute('purchase', id, {
      productId: saved.product.id,
      version: saved.product.version,
      key: randomUUID(),
    });
  };
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'off-record-pause-'));
    filename = join(directory, 'xp.sqlite');
    store = new XpStore(filename);
    now = 100000;
    members = new Map(
      [OWNER, ALICE, BOB].map((userId) => [
        userId,
        {
          userId,
          roleIds: [],
          bot: false,
          joinedAt: 1,
          displayName: '회원',
          nickname: null,
          manageable: true,
        },
      ]),
    );
    discord = {
      member: async (id) => structuredClone(members.get(id) ?? null),
      members: async () => structuredClone([...members.values()]),
      roles: async () => [
        {
          id: ROLE,
          name: '역할',
          position: 1,
          managed: false,
          dangerous: false,
          manageable: true,
        },
      ],
      addRole: async (id, role) => members.get(id).roleIds.push(role),
      pvpChannel: async () => {},
      pvpMessage: async () => ({ id: '777777777777777777' }),
      raffleChannel: async () => {},
      raffleMessage: async () => ({ id: '888888888888888888' }),
    };
    for (const id of members.keys()) store.activate(GUILD, id, now, 1);
    economy = makeEconomy();
    economy.pvp.wait = async () => {};
    for (const id of members.keys()) await adjust(id);
  });
  afterEach(async () => {
    await economy.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('only accepts owner changes with strict boolean/version input and optimistic concurrency', async () => {
    await rejects(toggle(true, ALICE), 'FORBIDDEN');
    for (const input of [
      { paused: 'true', version: 0 },
      { paused: true, version: -1 },
      { paused: true, version: 0.5 },
    ])
      await rejects(
        economy.botControl.change(OWNER, input),
        'INVALID_SETTINGS',
      );
    assert.throws(
      () => validateXpSettings('bot', { paused: true, changedAt: -1 }, {}),
      { message: 'INVALID_SETTINGS' },
    );
    await rejects(
      economy.execute('settings.update', OWNER, {
        section: 'bot',
        version: 0,
        patch: { paused: true },
      }),
      'FORBIDDEN',
    );
    assert.equal((await toggle(false)).version, 0);
    const paused = await toggle(true);
    assert.equal(paused.version, 1);
    assert.equal(paused.paused, true);
    await rejects(toggle(false, OWNER, 0), 'SETTINGS_CONFLICT');
    assert.equal((await toggle(true)).version, 1);
    await toggle(false);
    await rejects(toggle(true, OWNER, 0), 'SETTINGS_CONFLICT');
    const audits = store.database
      .prepare(
        "SELECT action FROM xp_audit WHERE action LIKE 'bot.%' ORDER BY id",
      )
      .all();
    assert.deepEqual(
      audits.map(({ action }) => action),
      ['bot.pause', 'bot.resume'],
    );
  });

  it('persists pause through closing/reopening the SQLite store and runtime', async () => {
    await toggle(true);
    await economy.close();
    store.close();
    store = new XpStore(filename);
    economy = makeEconomy();
    assert.equal(state().paused, true);
    assert.equal(state().version, 1);
    assert.throws(() => store.checkIn(GUILD, ALICE, now), {
      message: 'BOT_PAUSED',
    });
    await toggle(false);
    assert.equal(store.checkIn(GUILD, ALICE, ++now).awarded, true);
  });

  it('blocks every non-owner XP action, including delegated admin actions and idempotent retries', async () => {
    const gift = { userId: BOB, amount: 100, key: 'before-pause' };
    await economy.execute('gift.send', ALICE, gift);
    await toggle(true);
    for (const action of [
      'purchase',
      'gift.send',
      'game.play',
      'xp.adjust',
      'xp.adjustRole.preview',
      'xp.adjustRole',
      'order.review',
      'raffle.start',
      'raffle.join',
      'raffle.finish',
      'pvp.create',
      'pvp.select',
      'pvp.join',
      'pvp.decide',
      'pvp.cancel',
    ])
      await rejects(economy.execute(action, ALICE, {}), 'BOT_PAUSED');
    await rejects(economy.execute('gift.send', ALICE, gift), 'BOT_PAUSED');
    const code = xpApiError(new XpError('BOT_PAUSED'));
    assert.equal(code.status, 409);
    assert.match(code.body.error.message, /일시정지/u);
    for (const id of [ALICE, OWNER])
      assert.throws(
        () =>
          store.transaction(
            () =>
              store.applyXp(GUILD, id, 1000, {
                kind: 'adjust',
                key: randomUUID(),
                timestamp: now,
              }),
            ALICE,
          ),
        { message: 'BOT_PAUSED' },
      );
    assert.throws(
      () => store.refundXp(GUILD, ALICE, 1000, 'unapproved-refund', 0, now),
      { message: 'BOT_PAUSED' },
    );
  });

  it('allows owner passive XP, purchases, games, and direct gifts/adjustments to non-owners', async () => {
    await toggle(true);
    await adjust(ALICE, 123);
    assert.equal(balance(ALICE), 10123);
    const gift = await economy.execute('gift.send', OWNER, {
      userId: BOB,
      amount: 100,
      key: randomUUID(),
    });
    assert.ok(gift);
    assert.equal(balance(BOB), 10085);
    assert.equal(store.checkIn(GUILD, OWNER, ++now).awarded, true);
    assert.ok(store.message(GUILD, OWNER, 'owner-message', ++now) > 0);
    const result = await purchase(OWNER);
    assert.equal(result.order.state, 'completed');
    const game = await economy.execute('game.play', OWNER, {
      game: 'wheel',
      amount: 10,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    assert.ok(game);
    await rejects(adjust(ALICE, 1, ALICE), 'BOT_PAUSED');
  });

  it('keeps records, rankings, shop catalogues and authorized settings available', async () => {
    await toggle(true);
    assert.ok(await economy.execute('shop.list', ALICE));
    assert.ok(await economy.execute('game.records', ALICE));
    assert.ok(await economy.execute('game.records', ALICE, { userId: BOB }));
    assert.ok(store.profile(GUILD, ALICE));
    assert.ok(store.leaderboard(GUILD).length > 0);
    await economy.execute('settings.update', OWNER, {
      section: 'attendance',
      version: 0,
      patch: { rewardXp: 600 },
    });
    assert.equal(store.settings(GUILD, 'attendance').value.rewardXp, 600);
  });

  it('does not consume attendance, count paused messages, replay paused receipts, or award delayed messages', async () => {
    await toggle(true);
    now += 1000;
    assert.throws(() => store.checkIn(GUILD, ALICE, now), {
      message: 'BOT_PAUSED',
    });
    assert.equal(store.attendanceProfile(GUILD, ALICE, now).total, 0);
    const pausedAt = now;
    assert.equal(store.message(GUILD, ALICE, 'paused', pausedAt), 0);
    assert.equal(store.profile(GUILD, ALICE).messages, 0);
    now += 100000;
    await toggle(false);
    assert.equal(store.message(GUILD, ALICE, 'paused', now + 1), 0);
    assert.equal(store.message(GUILD, ALICE, 'delayed-paused', pausedAt), 0);
    assert.equal(balance(ALICE), 10000);
    assert.equal(store.checkIn(GUILD, ALICE, now + 1).awarded, true);
    assert.ok(store.message(GUILD, ALICE, 'after-resume', now + 1) > 0);
  });

  it('discards paused voice duration and fractional carry while preserving owner voice XP', async () => {
    store.voice(GUILD, ALICE, CHANNEL, 1, now);
    store.voice(GUILD, OWNER, CHANNEL, 1, now);
    now += 30000;
    await toggle(true);
    const before = balance(ALICE);
    const ownerBefore = balance(OWNER);
    now += 600000;
    store.checkpoint(now);
    assert.equal(balance(ALICE), before);
    assert.ok(balance(OWNER) > ownerBefore);
    assert.equal(store.profile(GUILD, ALICE).voiceMs, 30000);
    now += 90000;
    await toggle(false);
    store.checkpoint(now);
    assert.equal(balance(ALICE), before);
    assert.equal(store.session(GUILD, ALICE).elapsedMs, 0);
    now += 150000;
    store.checkpoint(now);
    assert.equal(balance(ALICE), before);
    now += 150000;
    store.checkpoint(now);
    assert.ok(balance(ALICE) > before);
    assert.equal(store.profile(GUILD, ALICE).voiceMs, 330000);
  });

  it('keeps membership current but skips balance resets on leave/rejoin during pause', async () => {
    await toggle(true);
    store.leave(GUILD, ALICE, ++now);
    assert.equal(store.member(GUILD, ALICE).active, 0);
    assert.equal(balance(ALICE), 10000);
    store.activate(GUILD, ALICE, ++now, 2);
    assert.equal(store.member(GUILD, ALICE).active, 1);
    assert.equal(balance(ALICE), 10000);
    await toggle(false);
    store.leave(GUILD, ALICE, ++now);
    assert.equal(balance(ALICE), 0);
  });

  it('waits for admitted games/presentation and rejects new mutations until pause commits', async () => {
    const entered = barrier();
    const release = barrier();
    const game = economy.execute(
      'game.play',
      ALICE,
      { game: 'wheel', amount: 10, channelId: CHANNEL, key: randomUUID() },
      async () => {
        entered.resolve();
        await release.promise;
      },
    );
    await entered.promise;
    const pausing = toggle(true);
    assert.equal(state().changing, true);
    assert.equal(state().paused, false);
    await rejects(toggle(true), 'BOT_PAUSE_BUSY');
    await rejects(adjust(BOB), 'BOT_PAUSE_BUSY');
    await rejects(economy.execute('game.play', ALICE, {}), 'BOT_PAUSE_BUSY');
    release.resolve();
    await game;
    await pausing;
    assert.equal(state().changing, false);
    assert.equal(state().paused, true);
  });

  it('refunds undelivered pending orders and never grants their roles after resume', async () => {
    economy.nicknameRunning = true;
    const receipt = await purchase();
    economy.nicknameRunning = false;
    assert.equal(receipt.order.state, 'pending');
    assert.equal(balance(ALICE), 9900);
    const result = await toggle(true);
    assert.equal(result.cancelled.orders, 1);
    assert.equal(economy.order(receipt.order.id).state, 'refunded');
    assert.equal(balance(ALICE), 10000);
    await toggle(false);
    now += 60000;
    await economy.tick();
    assert.deepEqual(members.get(ALICE).roleIds, []);
    assert.equal(balance(ALICE), 10000);
  });

  it('completes previously delivered orders rather than refunding a free permanent role', async () => {
    economy.nicknameRunning = true;
    const receipt = await purchase();
    economy.nicknameRunning = false;
    members.get(ALICE).roleIds.push(ROLE);
    await toggle(true);
    assert.equal(economy.order(receipt.order.id).state, 'completed');
    assert.equal(balance(ALICE), 9900);
  });

  it('fails explicitly without committing pause or refunds if Discord order verification fails', async () => {
    economy.nicknameRunning = true;
    const receipt = await purchase();
    economy.nicknameRunning = false;
    discord.member = async () => {
      throw new XpError('DISCORD_UNAVAILABLE');
    };
    await rejects(toggle(true), 'DISCORD_UNAVAILABLE');
    assert.equal(state().paused, false);
    assert.equal(state().changing, false);
    assert.equal(state().version, 0);
    assert.equal(balance(ALICE), 9900);
    assert.equal(economy.order(receipt.order.id).state, 'pending');
  });

  it('rolls back earlier refunds if a later order cannot safely be reconciled', async () => {
    economy.nicknameRunning = true;
    const first = await purchase();
    const second = await economy.execute('purchase', BOB, {
      productId: first.order.productId,
      version: first.order.product.version,
      key: randomUUID(),
    });
    economy.nicknameRunning = false;
    store.leave(GUILD, BOB, ++now);
    store.activate(GUILD, BOB, ++now, 2);
    members.get(BOB).joinedAt = 2;
    members.get(BOB).roleIds.push(ROLE);
    await rejects(toggle(true), 'STALE_MEMBER');
    assert.equal(state().paused, false);
    assert.equal(state().version, 0);
    assert.equal(balance(ALICE), 9900);
    assert.equal(economy.order(first.order.id).state, 'pending');
    assert.equal(economy.order(second.order.id).state, 'pending');
    assert.equal(verifyXpLedger(store.database).valid, true);
  });

  it('cancels selection/waiting PVP escrows and pending raffles with full reservation refunds', async () => {
    const match = await economy.execute('pvp.create', ALICE, {
      game: 'oddEven',
      amount: 100,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    const row = await raffle(BOB);
    assert.equal(balance(ALICE), 9900);
    assert.equal(balance(BOB), 9900);
    const result = await toggle(true);
    assert.equal(result.cancelled.pvp, 1);
    assert.equal(result.cancelled.raffles, 1);
    assert.equal(economy.pvp.get(match.id).state, 'cancelled');
    assert.equal(economy.raffles.get(row.id).state, 'cancelled');
    assert.equal(balance(ALICE), 10000);
    assert.equal(balance(BOB), 10000);
    await toggle(false);
    now += 1000000;
    await economy.tick();
    assert.equal(balance(ALICE), 10000);
    assert.equal(balance(BOB), 10000);
    const ledger = verifyXpLedger(store.database);
    assert.equal(ledger.valid, true);
  });

  it('allows owner-created scheduled raffles to pay non-owners while paused', async () => {
    await toggle(true);
    const row = await raffle(OWNER, { useButton: false, minutes: 1 });
    now += 60001;
    await economy.tick();
    const completed = economy.raffles.get(row.id);
    assert.equal(completed.state, 'completed');
    assert.equal(JSON.parse(completed.result_json).winnerId, ALICE);
    assert.equal(balance(ALICE), 10085);
  });

  it('refunds both players of a drawn PVP match without applying a draw fee', async () => {
    const waiting = await economy.execute('pvp.create', ALICE, {
      game: 'dice',
      amount: 100,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    const draw = await economy.execute('pvp.join', BOB, {
      id: waiting.id,
      roundIndex: waiting.roundIndex,
      channelId: CHANNEL,
      key: randomUUID(),
    });
    assert.equal(draw.state, 'draw');
    assert.equal(balance(ALICE), 9900);
    assert.equal(balance(BOB), 9900);
    await toggle(true);
    assert.equal(economy.pvp.get(draw.id).state, 'cancelled');
    assert.equal(balance(ALICE), 10000);
    assert.equal(balance(BOB), 10000);
    assert.equal(verifyXpLedger(store.database).valid, true);
  });

  it('does not resurrect raffle reservations forfeited by a previous membership reset', async () => {
    const row = await raffle();
    store.leave(GUILD, ALICE, ++now);
    assert.equal(balance(ALICE), 0);
    await toggle(true);
    const cancelled = economy.raffles.get(row.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(JSON.parse(cancelled.result_json).forfeited, true);
    assert.equal(balance(ALICE), 0);
    assert.equal(verifyXpLedger(store.database).valid, true);
  });

  it('exposes authenticated status and owner-only API control without delegating access', async () => {
    const api = {
      config: { guildId: GUILD },
      economy,
      store,
      clock: () => now,
      guildControl: { status: () => ({}), change: () => ({}) },
    };
    const route = (method, path, body, userId = OWNER) =>
      XpApi.prototype.route.call(
        api,
        method,
        new URL(path, 'https://api.test'),
        body,
        {
          actor: { userId, roleIds: [] },
          member: members.get(userId),
          session: { user: { id: userId } },
          permissions: ['guild.manage', 'bot.manage', 'xp.adjust'],
        },
      );
    await rejects(
      route('POST', '/api/owner/bot', { paused: true, version: 0 }, ALICE),
      'FORBIDDEN',
    );
    await rejects(route('GET', '/api/owner/bot', null, ALICE), 'FORBIDDEN');
    await rejects(
      route('POST', '/api/owner/bot', {
        paused: true,
        version: 0,
        extra: true,
      }),
      'INVALID_REQUEST',
    );
    await rejects(route('GET', '/api/bot?extra=1'), 'INVALID_REQUEST');
    assert.equal((await route('GET', '/api/bot', null, ALICE)).paused, false);
    await route('POST', '/api/owner/bot', { paused: true, version: 0 });
    assert.equal((await route('GET', '/api/me', null, ALICE)).bot.paused, true);
    assert.equal((await route('GET', '/api/bot', null, BOB)).paused, true);
    await rejects(
      route('POST', '/api/owner/guild', { guildId: CHANNEL, version: 0 }),
      'BOT_PAUSED',
    );
    api.hosting = { busy: true };
    await rejects(
      route('POST', '/api/owner/bot', { paused: false, version: 1 }),
      'HOST_BUSY',
    );
    api.hosting = null;
    api.guildControl.changing = true;
    await rejects(
      route('POST', '/api/owner/bot', { paused: false, version: 1 }),
      'HOST_BUSY',
    );
  });
});
