import assert from 'node:assert/strict';
import { beforeEach, afterEach, describe, it } from 'mocha';
import {
  ApplicationCommandOptionType,
  Client,
  CommandInteractionOptionResolver,
} from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { economyCommands, economyReply } from '../src/xp-economy-ui.js';
import { verifyXpLedger } from '../src/xp-api-maintenance.js';

const guildId = '111111111111111111';
const alice = '222222222222222222';
const bob = '333333333333333333';
const channelId = '444444444444444444';
const games = ['slots', 'wheel', 'oddEven', 'dice'];
const aliases = ['올인', 'all in', 'all'];
const barrier = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('All-in experience amounts', () => {
  let store, economy, sequence;
  const key = () => `all-in:${++sequence}`;
  const balance = (userId = alice) => store.member(guildId, userId).xp_milli;
  const credit = (milli, userId = alice) =>
    store.transaction(() =>
      store.applyXp(guildId, userId, milli, {
        kind: 'adjust',
        key: key(),
        timestamp: 100000,
      }),
    );
  const settings = (section, patch) =>
    economy.execute('settings.update', XP_OWNER_ID, {
      section,
      version: store.settings(guildId, section).version,
      patch,
    });
  const play = (game, amount, requestKey = key(), present = null) =>
    economy.execute(
      ['oddEven', 'dice'].includes(game) ? 'pvp.create' : 'game.play',
      alice,
      { game, amount, channelId, key: requestKey },
      present,
    );
  const gift = (amount, requestKey = key()) =>
    economy.execute('gift.send', alice, {
      userId: bob,
      amount,
      key: requestKey,
    });
  const raffle = (amount, patch = {}, userId = alice) =>
    economy.execute('raffle.start', userId, {
      amount,
      channelId,
      key: key(),
      ...patch,
    });
  const ledger = () =>
    store.database.prepare('SELECT * FROM xp_ledger ORDER BY id').all();

  beforeEach(() => {
    sequence = 0;
    store = new XpStore(':memory:');
    const members = [XP_OWNER_ID, alice, bob].map((userId) => ({
      userId,
      roleIds: [],
      bot: false,
      joinedAt: 1,
      nickname: null,
      displayName: '회원',
      manageable: true,
    }));
    for (const member of members)
      store.activate(guildId, member.userId, 100000, 1);
    economy = new XpEconomy(store, {
      guildId,
      clock: () => 100000,
      rng: () => 0,
      visualRng: () => 0,
      discord: {
        member: async (id) => members.find((member) => member.userId === id),
        members: async () => structuredClone(members),
        roles: async () => [],
        pvpChannel: async () => {},
        raffleChannel: async () => {},
        pvpMessage: async () => ({ id: '555555555555555555' }),
        raffleMessage: async () => ({ id: '555555555555555555' }),
      },
    });
  });

  afterEach(async () => {
    await economy.close();
    assert.equal(verifyXpLedger(store.database).valid, true);
    store.close();
  });

  for (const game of games)
    for (const amount of aliases)
      for (const xp of [5000, 10000, 15000])
        it(`uses min(balance, 10000) for ${game}, ${amount}, and ${xp} XP`, async () => {
          credit(xp * 1000);
          await settings('games', {
            [game]: {
              maxBetXp: 10000,
              ...(['slots', 'wheel'].includes(game)
                ? { maxPayoutXp: 1000000000 }
                : {}),
            },
          });
          const result = await play(game, amount);
          const stake = Math.min(xp, 10000);
          assert.equal(result.amountXp, stake);
          assert.equal(
            ledger().find((row) => row.kind === 'game_bet').delta_milli,
            -stake * 1000,
          );
          assert.equal(
            balance(),
            xp * 1000 - stake * 1000 + (result.payoutMilli ?? 0),
          );
        });

  for (const amount of aliases)
    it(`sends the whole available integer balance with included fees for ${amount}`, async () => {
      credit(101999);
      const result = await gift(amount);
      assert.equal(result.amountXp, 102);
      assert.equal(result.feeXp, 15);
      assert.equal(result.receivedXp, 87);
      assert.equal(balance(), 0);
      assert.equal(balance(bob), 87000);
    });

  for (const amount of aliases)
    for (const xp of [5000, 15000])
      it(`reserves at most the raffle limit for ${amount} and ${xp} XP`, async () => {
        credit(xp * 1000 + 999);
        const row = await raffle(amount);
        const used = Math.min(xp + 1, 10000);
        assert.equal(row.amount_xp, used);
        assert.equal(row.fee_xp, Math.round(used * 0.15));
        assert.equal(row.payout_xp, used - row.fee_xp);
        assert.equal(balance(), (xp + 1 - used) * 1000);
        const cancelled = await economy.execute('raffle.finish', alice, {
          id: row.id,
        });
        assert.equal(cancelled.state, 'cancelled');
        assert.equal(balance(), (xp + 1) * 1000);
      });

  it('accepts case-insensitive aliases, surrounding whitespace and ordinary numeric strings', () => {
    for (const value of [' ALL ', ' All \t In ', ' all  in ', ' 올인 '])
      assert.equal(economy.parseAmount(value, 'INVALID_BET'), 'all');
    for (const value of [1, '1', ' 00101 ', 1000000000, '1000000000'])
      assert.equal(economy.parseAmount(value, 'INVALID_BET'), Number(value));
  });

  it('rejects invalid numbers and unrecognized words without coercing them to all-in', async () => {
    credit(10000000);
    const before = ledger();
    for (const amount of [
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      null,
      undefined,
      true,
      {},
      '',
      ' ',
      '0',
      '-1',
      '1.5',
      '1e3',
      '0x10',
      '1,000',
      'allin',
      'all out',
      '올 인',
      '1000000001',
      '999999999999999999999',
      'a'.repeat(33),
    ]) {
      await assert.rejects(gift(amount), { code: 'INVALID_TRANSACTION' });
      await assert.rejects(play('slots', amount), { code: 'INVALID_BET' });
      await assert.rejects(play('dice', amount), { code: 'INVALID_BET' });
      await assert.rejects(raffle(amount), { code: 'INVALID_RAFFLE' });
    }
    assert.deepEqual(ledger(), before);
  });

  it('preserves ordinary numeric input and rejects excessive explicit bets instead of clamping them', async () => {
    credit(5000000);
    assert.equal((await play('slots', '100')).amountXp, 100);
    assert.equal((await gift('101')).amountXp, 101);
    assert.equal((await raffle('100')).amount_xp, 100);
    await assert.rejects(play('slots', '1001'), { code: 'INVALID_BET' });
    await assert.rejects(play('dice', 1001), { code: 'INVALID_BET' });
    await assert.rejects(raffle('10001'), { code: 'INVALID_RAFFLE' });
  });

  it('keeps minimum stakes and payout guards after rounding fractional credits', async () => {
    credit(499);
    for (const run of [
      () => play('slots', 'all'),
      () => play('dice', 'all'),
      () => gift('all'),
      () => raffle('all'),
    ])
      await assert.rejects(run(), { code: 'INVALID_BALANCE' });
    credit(8001);
    await assert.rejects(play('slots', '올인'), { code: 'INVALID_BET' });
    credit(1000000);
    await settings('games', { slots: { maxPayoutXp: 1 } });
    const before = ledger();
    await assert.rejects(play('slots', 'all in'), { code: 'PAYOUT_LIMIT' });
    assert.deepEqual(ledger(), before);
  });

  it('rounds a fractional credit before using the whole game wallet', async () => {
    credit(100999);
    const result = await play('slots', 'all');
    assert.equal(result.amountXp, 101);
    assert.equal(balance(), result.payoutMilli);
  });

  it('caps an all-in gift at the existing transaction ceiling', async () => {
    credit(1500000000000);
    const result = await gift('all');
    assert.equal(result.amountXp, 1000000000);
    assert.equal(balance(), 500000000000);
    assert.equal(balance(bob), 850000000000);
  });

  it('replays an all-in gift receipt without recomputing its amount or fee', async () => {
    credit(5000999);
    const requestKey = key();
    const result = await gift('올인', requestKey);
    credit(2000000);
    await settings('gift', { feePercent: 0 });
    const before = ledger();
    assert.deepEqual(await gift('올인', requestKey), result);
    assert.deepEqual(ledger(), before);
    assert.equal(balance(), 2000000);
    await assert.rejects(gift('all', requestKey), {
      code: 'TRANSACTION_CONFLICT',
    });
  });

  it('freezes an all-in game stake before animation without applying XP until reveal and replays its receipt', async () => {
    credit(500000);
    const requestKey = key();
    const result = await play(
      'slots',
      'all',
      requestKey,
      async (preview, signal, reveal) => {
        assert.equal(preview.amountXp, 500);
        assert.equal(balance(), 500000);
        assert.equal(
          ledger().some((row) => row.kind === 'game_bet'),
          false,
        );
        credit(200000);
        assert.equal(reveal().amountXp, 500);
      },
    );
    assert.equal(balance(), 200000 + result.payoutMilli);
    credit(300000);
    const before = ledger();
    assert.deepEqual(await play('slots', 'all', requestKey), result);
    assert.deepEqual(ledger(), before);
  });

  for (const action of ['gift', 'raffle'])
    it(`excludes pending animation funds from an all-in ${action}`, async () => {
      credit(5000000);
      const started = barrier();
      const release = barrier();
      const game = play('slots', 1000, key(), async () => {
        started.resolve();
        await release.promise;
      });
      await started.promise;
      try {
        const result = await (action === 'gift' ? gift('all') : raffle('all'));
        assert.equal(result.amountXp ?? result.amount_xp, 4000);
        assert.equal(balance(), 1000000);
        await assert.rejects(gift('all'), { code: 'INVALID_BALANCE' });
        await assert.rejects(raffle('all'), { code: 'INVALID_BALANCE' });
      } finally {
        release.resolve();
        await game;
      }
    });

  it('does not subtract already-debited PVP escrow twice from an all-in gift', async () => {
    credit(5000000);
    await play('dice', 1000);
    assert.equal((await gift('all')).amountXp, 4000);
    assert.equal(balance(), 0);
  });

  for (const game of ['oddEven', 'dice'])
    it(`replays ${game} creation without reserving or resolving the all-in amount again`, async () => {
      credit(500000);
      const requestKey = key();
      const result = await play(game, 'all in', requestKey);
      assert.equal(balance(), 0);
      credit(100000);
      const before = ledger();
      assert.deepEqual(await play(game, 'all in', requestKey), result);
      assert.deepEqual(ledger(), before);
    });

  it('replays a funded all-in raffle without reserving again after its balance is exhausted', async () => {
    credit(5000000);
    const requestKey = key();
    const result = await raffle('all', { key: requestKey });
    assert.equal(balance(), 0);
    const before = ledger();
    assert.deepEqual(await raffle('all', { key: requestKey }), result);
    assert.deepEqual(ledger(), before);
  });

  it('uses the owner wallet as the all-in basis for an unfunded raffle without changing its permission or charging it', async () => {
    credit(5000999, XP_OWNER_ID);
    const row = await raffle('all', { deductXp: false }, XP_OWNER_ID);
    assert.equal(row.amount_xp, 5001);
    assert.equal(row.payout_xp, 5001);
    assert.equal(row.fee_xp, 0);
    assert.equal(balance(XP_OWNER_ID), 5001000);
    await assert.rejects(raffle('all', { deductXp: false }), {
      code: 'FORBIDDEN',
    });
  });

  it('does not allow all-in for administrator XP adjustments', async () => {
    await assert.rejects(
      economy.execute('xp.adjust', XP_OWNER_ID, {
        userId: alice,
        amount: 'all',
        operation: 'add',
        reason: '시험',
        key: key(),
      }),
      { code: 'INVALID_TRANSACTION' },
    );
  });

  const commands = [
    ...games.map((game) => XP_KO.games[game].command),
    XP_KO.giftCommand,
    XP_KO.raffleCommand,
  ];
  for (const commandName of commands)
    it(`accepts a real Discord string option for ${commandName}`, async () => {
      credit(5000000);
      const client = new Client({ intents: [] });
      try {
        const options = new CommandInteractionOptionResolver(client, [
          {
            name: XP_KO.amountOption,
            type: ApplicationCommandOptionType.String,
            value: 'all in',
          },
          {
            name: XP_KO.memberOption,
            type: ApplicationCommandOptionType.User,
            user: { id: bob },
          },
        ]);
        assert.throws(() => options.getInteger(XP_KO.amountOption));
        const reply = await economyReply(economy, {
          commandName,
          id: key(),
          user: { id: alice },
          channelId,
          appPermissions: { has: () => true },
          options,
        });
        assert.ok(reply);
        const amount = games.some(
          (game) => XP_KO.games[game].command === commandName,
        )
          ? 1000
          : 5000;
        assert.equal(
          ledger().find((row) =>
            ['game_bet', 'gift_send', 'raffle_reserve'].includes(row.kind),
          ).delta_milli,
          -amount * 1000,
        );
      } finally {
        await client.destroy();
      }
    });

  for (const optionName of [XP_KO.amountOption, '금액'])
    it(`accepts cached integer commands using the ${optionName} option`, async () => {
      credit(1000000);
      const client = new Client({ intents: [] });
      try {
        await economyReply(economy, {
          commandName: XP_KO.giftCommand,
          id: key(),
          user: { id: alice },
          options: new CommandInteractionOptionResolver(client, [
            {
              name: optionName,
              type: ApplicationCommandOptionType.Integer,
              value: 101,
            },
            {
              name: XP_KO.memberOption,
              type: ApplicationCommandOptionType.User,
              user: { id: bob },
            },
          ]),
        });
        assert.equal(balance(bob), 86000);
      } finally {
        await client.destroy();
      }
    });

  it('publishes all-in help and string options for the seven supported commands', () => {
    for (const command of economyCommands()) {
      const option = command.options?.find(
        (item) => item.name === XP_KO.amountOption,
      );
      if (!option) continue;
      if (
        commands.includes(command.name) ||
        command.name === XP_KO.games.rps.command
      ) {
        assert.equal(option.type, ApplicationCommandOptionType.String);
        assert.equal(option.description, XP_KO.allInAmountDescription);
        assert.equal(option.min_length, 1);
        assert.equal(option.max_length, 32);
      } else {
        assert.equal(option.type, ApplicationCommandOptionType.Integer);
        assert.equal(option.description, XP_KO.amountDescription);
      }
      assert.equal(option.required, true);
    }
  });
});
