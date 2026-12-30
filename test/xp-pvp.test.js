import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { beforeEach, afterEach, describe, it } from 'mocha';
import { ComponentType, MessageFlags } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpEconomy } from '../src/xp-economy.js';
import {
  pvpMessage,
  pvpMessageFiles,
  pvpRollingMessage,
  pvpSelectionReply,
} from '../src/xp-pvp-ui.js';
import {
  pvpFeeMilli,
  defaultGameSettings,
  validateGameSettings,
  basicOutcomes,
} from '../src/xp-games.js';
import { economyCommands, economyReply } from '../src/xp-economy-ui.js';
import { XP_KO } from '../src/xp-locale-ko.js';
import { XP_ERRORS_KO } from '../src/xp-error-locale-ko.js';
import { migrateXpDatabase } from '../src/xp-migrations.js';
import { createXpDiscord } from '../src/xp-discord.js';
import { XpError } from '../src/xp-errors.js';
import {
  diceAnimationGif,
  diceResultImage,
  DICE_ANIMATION_MS,
} from '../src/xp-dice-image.js';
import { GAME_EXECUTION_TIMEOUT_MS } from '../src/xp-games.js';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';

const guildId = '111111111111111111';
const maximumMilli = Math.floor(Number.MAX_SAFE_INTEGER / 1000) * 1000;
const channelId = '444444444444444444';
const alice = '222222222222222222';
const bob = '333333333333333333';
const charlie = '555555555555555555';
const human = (userId) => ({ userId, bot: false, roleIds: [], joinedAt: 1 });
const isAnimation = (files) => files.some(({ name }) => name.endsWith('.gif'));
const diceParts = (message) => {
  assert.equal(message.flags, MessageFlags.IsComponentsV2);
  assert.equal(Object.hasOwn(message, 'content'), false);
  assert.equal(Object.hasOwn(message, 'embeds'), false);
  assert.equal(message.components[0].type, ComponentType.Container);
  return message.components[0].components;
};
const diceTexts = (message) =>
  diceParts(message)
    .filter((component) => component.type === ComponentType.TextDisplay)
    .map((component) => component.content);

describe('Actual two-player games, escrow and durable settlement', () => {
  let store, economy, discord, now, sequence, dice, sent;
  beforeEach(() => {
    store = new XpStore(':memory:');
    now = 100000;
    sequence = 0;
    dice = [0, 5];
    sent = [];
    discord = {
      member: async (id) =>
        [alice, bob, charlie].includes(id) ? human(id) : null,
      pvpChannel: async () => {},
      pvpMessage: async (row, body, files = []) => {
        sent.push({ row, body, files });
        return { id: row.message_id ?? '999999999999999999' };
      },
    };
    for (const id of [alice, bob, charlie]) {
      store.activate(guildId, id, now, 1);
      store.transaction(() =>
        store.applyXp(guildId, id, 10000000, {
          kind: 'adjust',
          key: 'opening',
          timestamp: now,
        }),
      );
    }
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      rng: () => dice.shift() ?? 0,
    });
    economy.pvp.wait = async () => {};
  });
  afterEach(async () => {
    await economy.close();
    store.close();
  });
  const key = () => `test:${++sequence}`;
  const balance = (id) => store.profile(guildId, id).xp;
  const adjust = (id, milli) =>
    store.transaction(() =>
      store.applyXp(guildId, id, milli, {
        kind: 'adjust',
        key: key(),
        timestamp: now,
      }),
    );
  const create = (game = 'dice', amount = 1000) =>
    economy.execute('pvp.create', alice, {
      game,
      amount,
      channelId,
      key: key(),
    });
  const action = (name, match, userId, choice, requestKey = key()) =>
    economy.execute(`pvp.${name}`, userId, {
      id: match.id,
      roundIndex: match.roundIndex,
      channelId,
      key: requestKey,
      ...(choice !== undefined ? { choice } : {}),
    });
  const changeSettings = (section, patch) => {
    const current = store.settings(guildId, section);
    store.database
      .prepare(
        `
      INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (guild_id, section) DO UPDATE SET
        version = excluded.version, value_json = excluded.value_json
    `,
      )
      .run(
        guildId,
        section,
        current.version + 1,
        JSON.stringify({ ...current.value, ...patch }),
        now,
        alice,
      );
  };

  it('keeps parity private, matches real users and pays winnings less 15% without minting XP', async () => {
    const selecting = await create('oddEven', 100);
    assert.equal(balance(alice), 9900);
    assert.equal(selecting.state, 'selection');
    assert.equal(
      pvpSelectionReply(selecting).components[0].components.length,
      2,
    );
    const waiting = await action('select', selecting, alice, 'odd');
    assert.equal(waiting.state, 'waiting');
    assert.match(
      pvpMessage(waiting).embeds[0].description,
      /호스트의 비공개 홀짝/u,
    );
    assert.doesNotMatch(pvpMessage(waiting).embeds[0].description, /방장/u);
    assert.equal(Object.hasOwn(waiting, 'creator_choice'), false);
    assert.equal(Object.hasOwn(waiting, 'answer'), false);
    assert.equal(waiting.result, null);
    const finished = await action('join', waiting, bob, 'odd');
    assert.equal(finished.result.winnerId, bob);
    assert.equal(finished.result.answer, 'odd');
    assert.equal(balance(alice), 9900);
    assert.equal(balance(bob), 10085);
    assert.equal(finished.result.feeXp, 15);
    assert.equal(balance(alice) + balance(bob), 20000 - 15);
    assert.equal(store.gameRecords(guildId, alice).total.roundCount, 1);
    assert.equal(store.gameRecords(guildId, bob).total.netXp, 85);
    assert.equal(pvpMessage(finished).components.length, 0);
    assert.equal(pvpMessage(finished).embeds.length, 1);
    assert.deepEqual(pvpMessageFiles(finished), []);
  });

  it('pays the parity host when the challenger guesses incorrectly', async () => {
    const waiting = await action(
      'select',
      await create('oddEven', 100),
      alice,
      'even',
    );
    const finished = await action('join', waiting, bob, 'odd');
    assert.equal(finished.result.winnerId, alice);
    assert.equal(balance(alice), 10085);
    assert.equal(balance(bob), 9900);
  });

  it('rolls two independent dice and charges 5% of profit, not the winning original stake', async () => {
    const finished = await action('join', await create(), bob);
    assert.deepEqual([finished.creatorRoll, finished.opponentRoll], [1, 6]);
    assert.equal(finished.result.winnerId, bob);
    assert.equal(balance(alice), 9000);
    assert.equal(balance(bob), 10950);
    assert.equal(finished.result.feeXp, 50);
    const record = store.gameRecords(guildId).total;
    assert.equal(record.roundCount, 2);
    assert.equal(record.wageredXp, 2000);
    assert.equal(record.netXp, -50);
    assert.equal(record.profitRate, -2.5);
  });

  it('charges both players 5% of their escrow on an agreed draw', async () => {
    dice = [2, 2];
    const draw = await action('join', await create(), bob);
    assert.equal(draw.state, 'draw');
    assert.equal(store.gameRecords(guildId).total.roundCount, 0);
    await action('decide', draw, alice, 'double');
    assert.equal(balance(alice), 9000);
    const finished = await action('decide', draw, bob, 'draw');
    assert.equal(finished.result.type, 'draw');
    assert.equal(balance(alice), 9950);
    assert.equal(balance(bob), 9950);
    assert.equal(finished.result.feeXp, 100);
    assert.equal(store.gameRecords(guildId).total.profitRate, -5);
  });

  it('requires two double votes, exceeds the initial-only limit and records one final match per player', async () => {
    dice = [2, 2, 0, 5];
    const draw = await action('join', await create(), bob);
    await action('decide', draw, alice, 'double');
    assert.equal(economy.pvp.get(draw.id).amount_xp, 1000);
    const finished = await action('decide', draw, bob, 'double');
    assert.equal(finished.amountXp, 2000);
    assert.equal(finished.roundIndex, 2);
    assert.equal(balance(alice), 8000);
    assert.equal(balance(bob), 11900);
    assert.equal(finished.result.feeXp, 100);
    const records = store.gameRecords(guildId, alice).total;
    assert.equal(records.roundCount, 1);
    assert.equal(records.wageredXp, 2000);
    const snapshot = JSON.parse(
      store.database
        .prepare('SELECT snapshot_json FROM xp_game_rounds WHERE user_id = ?')
        .get(alice).snapshot_json,
    );
    assert.equal(snapshot.rolls.length, 2);
  });

  it('caps both new stakes at the poorer total funds including already reserved XP', async () => {
    adjust(bob, -8500000);
    dice = [2, 2, 0, 5];
    const draw = await action('join', await create(), bob);
    assert.equal(balance(bob), 500);
    await action('decide', draw, alice, 'double');
    const finished = await action('decide', draw, bob, 'double');
    assert.equal(finished.amountXp, 1500);
    assert.equal(balance(alice), 8500);
    assert.equal(balance(bob), 2925);
    assert.equal(balance(alice) + balance(bob), 11500 - 75);
  });

  it('can reroll at the same stake when no extra funds are available', async () => {
    adjust(alice, -9000000);
    adjust(bob, -9000000);
    dice = [2, 2, 0, 5];
    const draw = await action('join', await create(), bob);
    await action('decide', draw, alice, 'double');
    const finished = await action('decide', draw, bob, 'double');
    assert.equal(finished.amountXp, 1000);
    assert.equal(balance(alice), 0);
    assert.equal(balance(bob), 1950);
  });

  it('rejects stale controls after another tie and does not charge or reroll twice', async () => {
    dice = [2, 2, 3, 3];
    const first = await action('join', await create(), bob);
    await action('decide', first, alice, 'double');
    const second = await action('decide', first, bob, 'double');
    assert.equal(second.state, 'draw');
    assert.equal(second.roundIndex, 2);
    await assert.rejects(action('decide', first, alice, 'double'), {
      message: 'PVP_STALE_ROUND',
    });
    const finished = await action('decide', second, alice, 'draw');
    assert.equal(balance(alice), 9900);
    assert.equal(balance(bob), 9900);
    assert.equal(finished.result.feeXp, 200);
  });

  it('refunds an unselected or unmatched lobby completely and excludes cancelled matches from records', async () => {
    const match = await create('oddEven');
    now = match.deadline;
    await economy.tick();
    assert.equal(economy.pvp.get(match.id).state, 'cancelled');
    assert.equal(balance(alice), 10000);
    assert.equal(store.gameRecords(guildId).total.roundCount, 0);
    assert.equal(sent.length, 0);
  });

  it('describes creator cancellation using host terminology', async () => {
    const cancelled = await action('cancel', await create(), alice);
    assert.match(
      JSON.stringify(pvpMessage(cancelled)),
      /호스트가 대결을 취소했습니다/u,
    );
    assert.doesNotMatch(JSON.stringify(pvpMessage(cancelled)), /방장/u);
    assert.equal(balance(alice), 10000);
  });

  it('automatically settles a draw with 5% fees when either decision is missing', async () => {
    dice = [2, 2];
    const draw = await action('join', await create(), bob);
    await action('decide', draw, alice, 'double');
    now = draw.deadline;
    await economy.tick();
    assert.equal(economy.pvp.get(draw.id).state, 'completed');
    assert.equal(balance(alice), 9950);
    assert.equal(balance(bob), 9950);
    await economy.tick();
    assert.equal(balance(alice), 9950);
  });

  it('admits exactly one concurrent challenger and never charges the rejected one', async () => {
    const match = await create();
    const results = await Promise.allSettled([
      action('join', match, bob),
      action('join', match, charlie),
    ]);
    assert.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      1,
    );
    assert.equal(
      results.filter((result) => result.status === 'rejected').length,
      1,
    );
    const chosen = economy.pvp.get(match.id).opponent_id;
    assert.equal(balance(chosen === bob ? charlie : bob), 10000);
    assert.equal(store.gameRecords(guildId).total.roundCount, 2);
  });

  it('replays identical successful requests without another debit, payout or record', async () => {
    const match = await create();
    const requestKey = key();
    const first = await action('join', match, bob, undefined, requestKey);
    const second = await action('join', match, bob, undefined, requestKey);
    assert.deepEqual(first, second);
    assert.equal(balance(bob), 10950);
    assert.equal(store.gameRecords(guildId).total.roundCount, 2);
  });

  it('blocks self participation, nonparticipant decisions and post-match fee-evasion cancellation', async () => {
    const match = await create();
    await assert.rejects(action('join', match, alice), { message: 'PVP_SELF' });
    dice = [2, 2];
    const draw = await action('join', match, bob);
    await assert.rejects(action('decide', draw, charlie, 'draw'), {
      message: 'PVP_PARTICIPANT_ONLY',
    });
    await assert.rejects(action('cancel', draw, alice), {
      message: 'PVP_CLOSED',
    });
    assert.equal(balance(charlie), 10000);
    assert.equal(balance(alice), 9000);
  });

  it('snapshots fees while an admin changes future game settings', async () => {
    const match = await create();
    changeSettings('games', {
      dice: { ...defaultGameSettings('dice'), feePercent: 50 },
    });
    const finished = await action('join', match, bob);
    assert.equal(finished.feePercent, 5);
    assert.equal(finished.result.feeXp, 50);
  });

  it('cancels and refunds both escrows before a leave/reset, without crediting a later generation', async () => {
    dice = [2, 2];
    const draw = await action('join', await create(), bob);
    store.leave(guildId, alice, now);
    assert.equal(economy.pvp.get(draw.id).state, 'cancelled');
    assert.equal(balance(alice), 0);
    assert.equal(balance(bob), 10000);
    store.activate(guildId, alice, now + 1, 2);
    await economy.tick();
    assert.equal(balance(alice), 0);
    assert.equal(store.gameRecords(guildId).total.roundCount, 0);
  });

  it('returns the reserved stake when leave policy preserves balances', async () => {
    changeSettings('lifecycle', { resetOnLeave: false });
    const match = await create();
    store.leave(guildId, alice, now);
    assert.equal(balance(alice), 10000);
    assert.equal(economy.pvp.get(match.id).state, 'cancelled');
  });

  it('can expire an existing match after constructing a replacement runtime', async () => {
    const match = await create();
    await economy.close();
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      rng: () => 0,
    });
    now = match.deadline;
    await economy.tick();
    assert.equal(balance(alice), 10000);
    assert.equal(economy.pvp.get(match.id).state, 'cancelled');
  });

  it('retains settlements when Discord delivery fails and retries without paying twice', async () => {
    const finished = await action('join', await create(), bob);
    discord.pvpMessage = async () => {
      throw new Error('offline');
    };
    await economy.pvp.publish(finished.id);
    assert.equal(economy.pvp.get(finished.id).notify_pending, 1);
    assert.equal(balance(bob), 10950);
    discord.pvpMessage = async () => ({ id: '999999999999999999' });
    now += 10000;
    await economy.tick();
    assert.equal(economy.pvp.get(finished.id).notify_pending, 0);
    assert.equal(balance(bob), 10950);
  });

  it('rolls back the challenger debit and vote when randomness fails', async () => {
    const match = await create();
    economy.rng = () => 6;
    await assert.rejects(action('join', match, bob), {
      message: 'INVALID_RANDOM',
    });
    assert.equal(balance(bob), 10000);
    assert.equal(economy.pvp.get(match.id).opponent_id, null);
    assert.equal(store.gameRecords(guildId).total.roundCount, 0);
  });

  it('reserves refund capacity and rejects impossible winnings before drawing', async () => {
    const match = await create();
    assert.throws(() =>
      adjust(alice, maximumMilli - store.member(guildId, alice).xp_milli),
    );
    await action('cancel', match, alice);
    adjust(alice, maximumMilli - store.member(guildId, alice).xp_milli);
    await assert.rejects(create(), { message: 'INVALID_BALANCE' });
    assert.equal(store.reservedPvpMilli(guildId, alice, 0), 0);
  });

  it('rounds XP fees before payouts for small wagers and validates PVP settings', async () => {
    assert.equal(pvpFeeMilli(1000, 5), 0);
    assert.equal(pvpFeeMilli(1, 0.01), 0);
    assert.equal(pvpFeeMilli(100000, 2.5), 3000);
    assert.equal(pvpFeeMilli(1000, 49.99), 0);
    assert.equal(pvpFeeMilli(1000, 50), 1000);
    assert.equal(pvpFeeMilli(1000, 100), 1000);
    assert.throws(() => pvpFeeMilli(1000, 5.001));
    for (const game of ['oddEven', 'dice']) {
      assert.equal(
        validateGameSettings(game, defaultGameSettings(game)).mode,
        'pvp',
      );
    }
    const match = await create('oddEven', 1);
    const waiting = await action('select', match, alice, 'odd');
    const finished = await action('join', waiting, bob, 'odd');
    assert.equal(finished.result.feeXp, 0);
    assert.equal(finished.result.payouts[1].netXp, 1);
  });

  it('removes old number guesses and routes Discord creation to a private parity selection', async () => {
    for (const game of ['oddEven', 'dice']) {
      const command = economyCommands().find(
        (item) => item.name === XP_KO.games[game].command,
      );
      assert.equal(command.options.length, 1);
      await assert.rejects(
        economy.execute('game.play', alice, {
          game,
          amount: 100,
          choice: 'odd',
          key: key(),
        }),
        { message: 'PVP_DISCORD_ONLY' },
      );
    }
    const response = await economyReply(economy, {
      id: key(),
      commandName: XP_KO.games.oddEven.command,
      channelId,
      user: { id: alice },
      options: { getInteger: () => 100 },
    });
    assert.equal(response.components[0].components.length, 2);
    assert.equal(response.allowedMentions.parse.length, 0);
    assert.equal(balance(alice), 9900);
  });

  it('rejects initial over-limit stakes, empty wallets and invalid parity without changing escrow', async () => {
    await assert.rejects(create('dice', 1001), { message: 'INVALID_BET' });
    adjust(bob, -10000000);
    const match = await create('oddEven', 100);
    await assert.rejects(action('select', match, alice, '3'), {
      message: 'INVALID_CHOICE',
    });
    const waiting = await action('select', match, alice, 'odd');
    await assert.rejects(action('join', waiting, bob, 'odd'), {
      message: 'INVALID_BALANCE',
    });
    assert.equal(economy.pvp.get(match.id).opponent_id, null);
    assert.equal(balance(bob), 0);
    assert.equal(store.gameRecords(guildId).total.roundCount, 0);
  });

  it('rolls back double votes and extra stakes on invalid RNG and permits the same request to retry', async () => {
    dice = [0, 0];
    const match = await action('join', await create(), bob);
    await action('decide', match, alice, 'double');
    const before = economy.pvp.get(match.id);
    const requestKey = key();
    economy.rng = () => 6;
    await assert.rejects(action('decide', match, bob, 'double', requestKey), {
      message: 'INVALID_RANDOM',
    });
    assert.deepEqual(economy.pvp.get(match.id), before);
    assert.equal(balance(alice), 9000);
    assert.equal(balance(bob), 9000);
    economy.rng = () => 0;
    const doubled = await action('decide', match, bob, 'double', requestKey);
    assert.equal(doubled.amountXp, 2000);
    assert.equal(balance(alice), 8000);
    assert.equal(balance(bob), 8000);
  });

  it('renders shared tie controls and participant votes without invalidating the other player controls', async () => {
    dice = [0, 0];
    const match = await action('join', await create(), bob);
    const initial = pvpMessage(match);
    assert.equal(initial.components[1].components.length, 2);
    assert.equal(initial.components[1].components[0].label, '묻고 더블');
    assert.ok(XP_KO.pvpDrawDeadline(now, 5).includes('묻고 더블'));
    assert.ok(XP_ERRORS_KO.PVP_ALREADY_CHOSEN.includes('묻고 더블'));
    assert.match(
      initial.components[1].components[0].custom_id,
      /^xe:p:decide:[a-f0-9]{22}:1:double$/,
    );
    const voted = await action('decide', match, alice, 'double');
    const updated = pvpMessage(voted);
    assert.equal(voted.roundIndex, match.roundIndex);
    assert.ok(diceTexts(updated)[2].includes('묻고 더블 선택 완료'));
    assert.ok(diceTexts(updated)[2].includes(`<@${bob}>`));
    assert.equal(balance(alice), 9000);
  });

  it('preserves safe-integer wealth with legacy overlapping escrows and prevents further games', async () => {
    for (const id of [alice, bob, charlie]) {
      adjust(id, maximumMilli - store.member(guildId, id).xp_milli);
    }
    const games = store.settings(guildId, 'games').value;
    changeSettings('games', { dice: { ...games.dice, feePercent: 100 } });
    economy.rng = () => 0;
    let firstId;
    for (const opponent of [bob, charlie]) {
      let waiting;
      if (opponent === bob) {
        waiting = await create();
        firstId = waiting.id;
      } else {
        const legacy = {
          ...economy.pvp.get(firstId),
          id: 'a'.repeat(22),
          state: 'waiting',
          amount_xp: 1000,
          opponent_id: null,
          opponent_generation: null,
          opponent_reset_version: null,
          creator_roll: null,
          opponent_roll: null,
          creator_double: 0,
          opponent_double: 0,
          round_index: 1,
          revision: 1,
          rolls_json: '[]',
          result_json: null,
          animation_pending: 0,
          animation_until: 0,
        };
        store.transaction(() => {
          economy.change(
            alice,
            -1000000,
            'game_bet',
            'legacy:overlap',
            store.member(guildId, alice),
          );
          const columns = Object.keys(legacy);
          store.database
            .prepare(
              `INSERT INTO xp_pvp_matches (${columns.join(',')})
            VALUES (${columns.map(() => '?').join(',')})`,
            )
            .run(...Object.values(legacy));
        });
        waiting = economy.pvp.view(legacy);
      }
      let match = await action('join', waiting, opponent);
      while (match.amountXp < 4503599627370) {
        await action('decide', match, alice, 'double');
        match = await action('decide', match, opponent, 'double');
      }
      assert.equal(match.amountXp, 4503599627370);
    }
    assert.equal(store.member(guildId, alice).xp_milli, 0);
    await assert.rejects(create('dice', 1), { message: 'GAME_IN_PROGRESS' });
    assert.equal(store.reservedPvpMilli(guildId, alice, 0), maximumMilli);
  });

  it('enforces creator and challenger access restrictions and fully refunds a disabled game', async () => {
    const games = store.settings(guildId, 'games').value;
    const config = {
      ...games.dice,
      allowedRoleIds: [guildId],
      allowedChannelIds: [channelId],
    };
    changeSettings('games', { dice: config });
    await assert.rejects(create(), { message: 'GAME_RESTRICTED' });
    discord.member = async (id) => ({
      ...human(id),
      roleIds: id === alice ? [guildId] : [],
    });
    const match = await create();
    await assert.rejects(action('join', match, bob), {
      message: 'GAME_RESTRICTED',
    });
    await assert.rejects(
      economy.execute('pvp.create', alice, {
        game: 'dice',
        amount: 1,
        channelId: guildId,
        key: key(),
      }),
      { message: 'GAME_RESTRICTED' },
    );
    changeSettings('games', { dice: { ...config, enabled: false } });
    await economy.pvp.tick();
    assert.equal(economy.pvp.get(match.id).state, 'cancelled');
    assert.equal(balance(alice), 10000);
    assert.equal(balance(bob), 10000);
  });

  it('retains a newer pending revision when an older public message finishes sending', async () => {
    const match = await create();
    let release, started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    discord.pvpMessage = async (row, body) => {
      sent.push({ row, body });
      await new Promise((resolve) => {
        release = resolve;
        started();
      });
      return { id: '999999999999999999' };
    };
    const publishing = economy.pvp.publish(match.id);
    await ready;
    await action('join', match, bob);
    release();
    await publishing;
    assert.equal(economy.pvp.get(match.id).notify_pending, 1);
    discord.pvpMessage = async (row, body) => {
      sent.push({ row, body });
      return { id: row.message_id };
    };
    await economy.pvp.tick();
    assert.equal(sent.length, 3);
    assert.equal(economy.pvp.get(match.id).notify_pending, 0);
    assert.deepEqual(
      sent[2].body,
      pvpMessage(economy.pvp.view(economy.pvp.get(match.id))),
    );
    assert.equal(store.gameRecords(guildId).total.roundCount, 2);
  });

  it('keeps small draw refunds, wallet values and game records in whole XP', async () => {
    adjust(alice, -9999000);
    dice = [0, 0];
    const match = await action('join', await create('dice', 1), bob);
    await action('decide', match, alice, 'draw');
    const record = store.gameRecords(guildId, alice).total;
    assert.equal(record.netXp, 0);
    assert.match(XP_KO.gameRecordValue(record), /순이익:\*\* 0 xp/);
    assert.equal(store.member(guildId, alice).xp_milli, 1000);
    assert.equal(XP_KO.pvpXpValue(950 / 1000), '1 xp');
    assert.equal(balance(alice), 1);
  });

  it('upgrades schema9 settings without rewriting existing financial tables or committed solo receipts', async () => {
    const actor = await economy.trusted(alice);
    const input = { game: 'oddEven', amount: 1, choice: 'odd', key: key() };
    const receipt = economy.request('game.play', actor, input, () => {
      const member = economy.assertGeneration(actor);
      economy.change(alice, -1000, 'game_bet', 'legacy:bet', member);
      economy.change(alice, 2000, 'game_payout', 'legacy:payout', member);
      store.database
        .prepare(
          `
        INSERT INTO xp_game_rounds (guild_id,user_id,game,amount_xp,payout_milli,outcome,
          settings_version,snapshot_json,generation,created_at)
        VALUES (?,?,'oddEven',1,2000,'legacy',0,'{"mode":"basic","targetRtp":94}',?,?)
      `,
        )
        .run(guildId, alice, member.generation, now);
      return { game: 'oddEven', payoutXp: 2, netXp: 1, rtp: 94 };
    });
    changeSettings('games', {
      oddEven: {
        enabled: false,
        mode: 'basic',
        minBetXp: 17,
        maxBetXp: 999,
        targetRtp: 94,
        maxPayoutXp: 10000,
        cooldownSeconds: 10,
        outcomes: basicOutcomes('oddEven', 94),
        allowedRoleIds: [guildId],
        allowedChannelIds: [channelId],
      },
    });
    const db = store.database;
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('xp_settings','xp_pvp_matches')",
      )
      .all();
    const before = tables.map(({ name }) =>
      db.prepare(`SELECT * FROM "${name}"`).all(),
    );
    const version = store.settings(guildId, 'games').version;
    db.exec(
      'DROP TABLE xp_pvp_matches; DROP TABLE xp_rps_rounds; PRAGMA user_version=9;',
    );
    migrateXpDatabase(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 37);
    assert.deepEqual(
      tables.map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all()),
      before,
    );
    const migrated = store.settings(guildId, 'games');
    assert.equal(migrated.version, version + 1);
    assert.deepEqual(migrated.value.oddEven, {
      enabled: false,
      mode: 'pvp',
      minBetXp: 17,
      maxBetXp: 999,
      allowedRoleIds: [guildId],
      allowedChannelIds: [channelId],
      feePercent: 15,
      waitSeconds: 300,
    });
    assert.deepEqual(await economy.execute('game.play', alice, input), receipt);
    await assert.rejects(
      economy.execute('game.play', alice, { ...input, key: key() }),
      { message: 'PVP_DISCORD_ONLY' },
    );
    assert.equal(balance(alice), 10001);
    migrateXpDatabase(db);
    assert.equal(store.settings(guildId, 'games').version, migrated.version);
  });

  it('rolls back schema10 creation and settings writes when a late migration fails', () => {
    changeSettings('games', {});
    store.database.exec(
      "DROP TABLE xp_pvp_matches; UPDATE xp_settings SET value_json='{' WHERE section='games'; PRAGMA user_version=9;",
    );
    assert.throws(() => migrateXpDatabase(store.database), SyntaxError);
    assert.equal(
      store.database.prepare('PRAGMA user_version').get().user_version,
      9,
    );
    assert.equal(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='xp_pvp_matches'",
        )
        .get().n,
      0,
    );
    assert.equal(balance(alice), 10000);
  });

  it('blocks every new game during private selection, waiting and draw, without blocking other members', async () => {
    const selecting = await create('oddEven', 10);
    for (const game of ['dice', 'oddEven'])
      await assert.rejects(create(game, 1), { message: 'GAME_IN_PROGRESS' });
    for (const game of ['slots', 'wheel'])
      await assert.rejects(
        economy.execute('game.play', alice, {
          game,
          amount: 1,
          key: key(),
        }),
        { message: 'GAME_IN_PROGRESS' },
      );
    const actor = await economy.trusted(alice);
    assert.throws(
      () => economy.game(actor, { game: 'slots', amount: 1, key: key() }),
      { message: 'GAME_IN_PROGRESS' },
    );
    assert.equal(balance(alice), 9990);
    await economy.execute('game.play', charlie, {
      game: 'slots',
      amount: 10,
      key: key(),
    });
    const waiting = await action('select', selecting, alice, 'odd');
    await assert.rejects(create(), { message: 'GAME_IN_PROGRESS' });
    await action('cancel', waiting, alice);
    assert.equal(balance(alice), 10000);
    dice = [0, 0];
    const draw = await action('join', await create(), bob);
    for (const id of [alice, bob])
      await assert.rejects(
        economy.execute('game.play', id, {
          game: 'wheel',
          amount: 1,
          key: key(),
        }),
        { message: 'GAME_IN_PROGRESS' },
      );
    const finished = await action('decide', draw, alice, 'draw');
    await economy.pvp.publish(finished.id);
    assert.equal((await create('oddEven', 1)).state, 'selection');
  });

  it('atomically prevents duplicate creation while preserving an exact create replay', async () => {
    const input = { game: 'dice', amount: 100, channelId, key: key() };
    const results = await Promise.allSettled([
      economy.execute('pvp.create', alice, input),
      economy.execute('pvp.create', alice, { ...input, key: key() }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(
      results.find((r) => r.status === 'rejected').reason.code,
      'GAME_IN_PROGRESS',
    );
    assert.equal(balance(alice), 9900);
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_pvp_matches').get()
        .n,
      1,
    );
    assert.equal(
      (await economy.execute('pvp.create', alice, input)).id,
      results[0].value.id,
    );
  });

  it('rejects joining another duel while busy and leaves both escrow and votes untouched', async () => {
    const waiting = await create();
    const bobMatch = await economy.execute('pvp.create', bob, {
      game: 'oddEven',
      amount: 100,
      channelId,
      key: key(),
    });
    await assert.rejects(action('join', waiting, bob), {
      message: 'GAME_IN_PROGRESS',
    });
    assert.equal(balance(bob), 9900);
    assert.equal(economy.pvp.get(waiting.id).opponent_id, null);
    await action('cancel', bobMatch, bob);
    assert.equal((await action('join', waiting, bob)).state, 'completed');
  });

  it('gates PVP create and join while a solo game is fetching membership', async () => {
    const waiting = await create();
    let release, started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const original = discord.member;
    discord.member = async (id) => {
      if (id === bob) {
        started();
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return original(id);
    };
    const solo = economy.execute('game.play', bob, {
      game: 'slots',
      amount: 10,
      key: key(),
    });
    await ready;
    discord.member = original;
    try {
      await assert.rejects(action('join', waiting, bob), {
        message: 'GAME_IN_PROGRESS',
      });
      await assert.rejects(
        economy.execute('pvp.create', bob, {
          game: 'oddEven',
          amount: 1,
          channelId,
          key: key(),
        }),
        { message: 'GAME_IN_PROGRESS' },
      );
      assert.equal(balance(bob), 10000);
    } finally {
      release();
      await solo;
    }
    dice = [0, 5];
    assert.equal((await action('join', waiting, bob)).state, 'completed');
  });

  it('rechecks a PVP creator after channel validation yields to a solo presentation', async () => {
    let channelReady, releaseChannel, presenting, releaseSolo;
    const ready = new Promise((resolve) => {
      channelReady = resolve;
    });
    discord.pvpChannel = async () => {
      channelReady();
      await new Promise((resolve) => {
        releaseChannel = resolve;
      });
    };
    const pending = create().then(
      () => assert.fail('Concurrent PVP creation was accepted.'),
      (error) => assert.equal(error.code, 'GAME_IN_PROGRESS'),
    );
    await ready;
    discord.pvpChannel = async () => {};
    const bobMatch = await economy.execute('pvp.create', bob, {
      game: 'dice',
      amount: 100,
      channelId,
      key: key(),
    });
    const soloReady = new Promise((resolve) => {
      presenting = resolve;
    });
    const solo = economy.execute(
      'game.play',
      alice,
      {
        game: 'slots',
        amount: 10,
        key: key(),
      },
      async () => {
        presenting();
        await new Promise((resolve) => {
          releaseSolo = resolve;
        });
      },
    );
    await soloReady;
    try {
      await assert.rejects(action('join', bobMatch, alice), {
        message: 'GAME_IN_PROGRESS',
      });
      assert.equal(balance(bob), 9900);
      releaseChannel();
      await pending;
    } finally {
      releaseSolo();
      await solo;
    }
    assert.equal(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_pvp_matches').get()
        .n,
      1,
    );
  });

  it('holds both participants until the animation and result edit finish, with no early result reveal', async () => {
    const finished = await action('join', await create(), bob);
    let release, started, duration;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    economy.pvp.wait = async (ms) => {
      duration = ms;
      started();
      await new Promise((resolve) => {
        release = resolve;
      });
    };
    const publishing = economy.pvp.publish(finished.id);
    await ready;
    try {
      assert.equal(duration, DICE_ANIMATION_MS);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].files[0].name, 'pvp-dice.gif');
      assert.equal(
        sent[0].files[0].data,
        diceAnimationGif(finished.creatorRoll, finished.opponentRoll),
      );
      const rolling = diceParts(sent[0].body);
      assert.deepEqual(
        rolling.map((part) => part.type),
        [
          ComponentType.TextDisplay,
          ComponentType.TextDisplay,
          ComponentType.MediaGallery,
        ],
      );
      assert.equal(rolling[2].items[0].media.url, 'attachment://pvp-dice.gif');
      assert.equal(sent[0].body.components.length, 1);
      assert.match(rolling[0].content, /주사위 굴리는 중/);
      for (const id of [alice, bob])
        await assert.rejects(
          economy.execute('game.play', id, {
            game: 'slots',
            amount: 1,
            key: key(),
          }),
          { message: 'GAME_IN_PROGRESS' },
        );
      await assert.rejects(create('oddEven', 1), {
        message: 'GAME_IN_PROGRESS',
      });
      assert.equal(dice.length, 0);
      assert.equal(balance(bob), 10950);
    } finally {
      release();
      await publishing;
    }
    assert.equal(sent.length, 2);
    assert.equal(sent[1].body.attachments[0].filename, 'pvp-dice-result.png');
    assert.equal(
      diceParts(sent[1].body)[2].items[0].media.url,
      'attachment://pvp-dice-result.png',
    );
    assert.equal(
      sent[1].files[0].data,
      diceResultImage(finished.creatorRoll, finished.opponentRoll),
    );
    assert.equal(sent[1].body.components.length, 1);
    const resultParts = diceParts(sent[1].body);
    assert.deepEqual(
      resultParts.map((part) => part.type),
      [
        ComponentType.TextDisplay,
        ComponentType.TextDisplay,
        ComponentType.MediaGallery,
        ComponentType.TextDisplay,
        ComponentType.TextDisplay,
      ],
    );
    assert.equal(resultParts[1].content, `<@${alice}> 대 <@${bob}>`);
    assert.ok(resultParts[3].content.startsWith(`${XP_KO.pvpWinner(bob)}\n`));
    assert.deepEqual(sent[1].body.attachments, [
      { id: '0', filename: 'pvp-dice-result.png' },
    ]);
    assert.match(resultParts[3].content, /\n\*\*경험치 변동:\*\* /);
    assert.match(resultParts[3].content, /\n\*\*잔여 경험치:\*\* /);
    assert.equal(economy.pvp.get(finished.id).animation_until, 0);
    assert.equal((await create('oddEven', 1)).state, 'selection');
  });

  it('places persisted dice immediately above the outcome in one container without an ALT badge', async () => {
    dice = [2, 2];
    const draw = await action('join', await create(), bob);
    const drawBody = pvpMessage(draw);
    const drawParts = diceParts(drawBody);
    assert.equal(drawParts[1].content, `<@${alice}> 대 <@${bob}>`);
    assert.ok(
      drawParts[3].content.startsWith(
        `${XP_KO.pvpDrawHelp(draw.amountXp, draw.drawFeePercent)}\n`,
      ),
    );
    assert.equal(
      drawParts[2].items[0].media.url,
      'attachment://pvp-dice-result.png',
    );
    assert.ok(drawParts[3].content.includes(`**${XP_KO.pvpDecisionLabel}:** `));
    assert.equal(drawBody.components[1].components[0].label, '묻고 더블');
    assert.equal(Object.hasOwn(drawParts[2].items[0], 'description'), false);
    assert.deepEqual(drawBody.attachments, [
      { id: '0', filename: 'pvp-dice-result.png' },
    ]);
    assert.equal(pvpMessageFiles(draw)[0].data, diceResultImage(3, 3));
    const finished = await action('decide', draw, alice, 'draw');
    const final = pvpMessage(finished);
    const finalParts = diceParts(final);
    assert.equal(finalParts[0].content, '### 🎲 주사위 | 결과');
    assert.equal(finalParts[1].content, `<@${alice}> 대 <@${bob}>`);
    assert.ok(finalParts[3].content.startsWith(`${XP_KO.pvpDraw}\n`));
    assert.equal(
      finalParts[2].items[0].media.url,
      'attachment://pvp-dice-result.png',
    );
    assert.deepEqual(final.attachments, drawBody.attachments);
    assert.match(finalParts[3].content, /\n\*\*경험치 변동:\*\* /);
    assert.match(finalParts[3].content, /\n\*\*잔여 경험치:\*\* /);
    assert.equal(final.components.length, 1);
    assert.equal(pvpMessageFiles(finished)[0].data, diceResultImage(3, 3));
    await economy.pvp.publish(finished.id);
    const waiting = await create('oddEven', 1);
    const cancelled = await action('cancel', waiting, alice);
    assert.deepEqual(pvpMessageFiles(cancelled), []);
    assert.deepEqual(pvpMessage(cancelled).attachments, []);
  });

  it('keeps waiting and cancelled dice messages in V2 while parity retains legacy embeds', async () => {
    const waiting = await create();
    const invitation = pvpMessage(waiting);
    assert.match(diceTexts(invitation)[0], /주사위/);
    assert.equal(invitation.components.length, 3);
    assert.equal(invitation.components[1].type, ComponentType.ActionRow);
    assert.equal(invitation.components[1].components[0].label, XP_KO.pvpRoll);
    assert.deepEqual(invitation.attachments, []);
    assert.deepEqual(pvpMessageFiles(waiting), []);
    const cancelled = await action('cancel', waiting, alice);
    const cancellation = pvpMessage(cancelled);
    assert.match(diceTexts(cancellation)[0], /대결 취소/);
    assert.equal(cancellation.components.length, 1);
    assert.ok(
      diceParts(cancellation).every(
        (part) => part.type === ComponentType.TextDisplay,
      ),
    );
    assert.deepEqual(cancellation.attachments, []);
    assert.deepEqual(pvpMessageFiles(cancelled), []);
    for (const message of [invitation, cancellation])
      assert.deepEqual(message.allowed_mentions, {
        parse: [],
        replied_user: false,
      });
    const parity = await action(
      'select',
      await create('oddEven', 1),
      alice,
      'odd',
    );
    const parityBody = pvpMessage(parity);
    assert.equal(parityBody.embeds.length, 1);
    assert.equal(Object.hasOwn(parityBody, 'flags'), false);
    assert.equal(parityBody.components.length, 2);
  });

  it('uses V2 throughout invitation, animation, tie votes and a double-round result', async () => {
    dice = [0, 0, 5, 0];
    const waiting = await create();
    await economy.pvp.publish(waiting.id);
    const draw = await action('join', waiting, bob);
    await economy.pvp.publish(draw.id);
    const voted = await action('decide', draw, alice, 'double');
    await economy.pvp.publish(voted.id);
    const finished = await action('decide', voted, bob, 'double');
    await economy.pvp.publish(finished.id);
    assert.equal(finished.state, 'completed');
    assert.equal(finished.result.winnerId, alice);
    assert.equal(sent.length, 6);
    assert.equal(
      sent.filter((message) => isAnimation(message.files)).length,
      2,
    );
    for (const { body } of sent) {
      diceParts(body);
      assert.deepEqual(body.allowed_mentions, {
        parse: [],
        replied_user: false,
      });
    }
    assert.ok(
      diceParts(sent.at(-1).body)[3].content.startsWith(
        `${XP_KO.pvpWinner(alice)}\n`,
      ),
    );
    assert.equal(sent.at(-1).files[0].data, diceResultImage(6, 1));
    assert.equal(economy.pvp.get(finished.id).notify_pending, 0);
  });

  it('retries failed result-image delivery with the same rolls and no duplicate settlement', async () => {
    const finished = await action('join', await create(), bob);
    let failResult = true,
      finals = 0;
    discord.pvpMessage = async (row, body, files = []) => {
      if (!isAnimation(files)) {
        finals += 1;
        assert.equal(files[0].data, diceResultImage(1, 6));
        if (failResult) throw new Error('Result upload failed.');
      }
      return { id: '999999999999999999' };
    };
    await economy.pvp.publish(finished.id);
    assert.equal(economy.pvp.get(finished.id).notify_pending, 1);
    assert.equal(balance(bob), 10950);
    failResult = false;
    now += 10000;
    await economy.pvp.tick();
    assert.equal(finals, 2);
    assert.equal(economy.pvp.get(finished.id).notify_pending, 0);
    assert.equal(balance(bob), 10950);
    assert.equal(store.gameRecords(guildId).total.roundCount, 2);
  });

  it('holds the game lock through final Discord acknowledgement after the animation deadline', async () => {
    const finished = await action('join', await create(), bob);
    let release, started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    economy.pvp.wait = async (ms) => {
      now += ms;
    };
    discord.pvpMessage = async (row, body, files = []) => {
      if (!isAnimation(files)) {
        started();
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return { id: '999999999999999999' };
    };
    const publishing = economy.pvp.publish(finished.id);
    await ready;
    try {
      assert.equal(economy.pvp.get(finished.id).animation_until, now);
      await assert.rejects(create(), { message: 'GAME_IN_PROGRESS' });
      await assert.rejects(
        economy.execute('game.play', bob, {
          game: 'slots',
          amount: 10,
          key: key(),
        }),
        { message: 'GAME_IN_PROGRESS' },
      );
    } finally {
      release();
      await publishing;
    }
    await create('oddEven', 1);
  });

  it('reveals the result 2-3 seconds after the rolling message using the real scheduler', async () => {
    const finished = await action('join', await create(), bob);
    let start, elapsed;
    discord.pvpMessage = async (row, body, files = []) => {
      if (isAnimation(files)) start = performance.now();
      else elapsed = performance.now() - start;
      return { id: '999999999999999999' };
    };
    economy.pvp.wait = wait;
    await economy.pvp.publish(finished.id);
    assert.ok(
      elapsed >= DICE_ANIMATION_MS && elapsed < 3000,
      `Result was revealed after ${elapsed}ms.`,
    );
  }).timeout(5000);

  it('provides the full configured draw decision window after animation, including delayed uploads', async () => {
    const games = store.settings(guildId, 'games').value;
    changeSettings('games', { dice: { ...games.dice, decisionSeconds: 10 } });
    dice = [0, 0];
    const draw = await action('join', await create(), bob);
    discord.pvpMessage = async (row, body, files = []) => {
      if (isAnimation(files)) now += 4000;
      return { id: '999999999999999999' };
    };
    economy.pvp.wait = async (ms) => {
      now += ms;
    };
    await economy.pvp.publish(draw.id);
    const row = economy.pvp.get(draw.id);
    assert.equal(row.deadline - now, 10000);
    now = row.deadline - 1;
    await economy.pvp.tick();
    assert.equal(economy.pvp.get(draw.id).state, 'draw');
    now += 1;
    await economy.pvp.tick();
    assert.equal(economy.pvp.get(draw.id).state, 'completed');
    assert.equal(balance(alice), 9950);
    assert.equal(balance(bob), 9950);
  });

  it('animates every 묻고 더블 reroll without charging again during publication', async () => {
    dice = [0, 0, 0, 5];
    const draw = await action('join', await create(), bob);
    const durations = [];
    economy.pvp.wait = async (ms) => {
      durations.push(ms);
    };
    await economy.pvp.publish(draw.id);
    assert.equal(sent[1].body.components[1].components[0].label, '묻고 더블');
    await action('decide', draw, alice, 'double');
    const finished = await action('decide', draw, bob, 'double');
    await economy.pvp.publish(finished.id);
    assert.deepEqual(durations, [DICE_ANIMATION_MS, DICE_ANIMATION_MS]);
    assert.equal(
      sent.filter((message) => isAnimation(message.files)).length,
      2,
    );
    const animations = sent.filter((message) => isAnimation(message.files));
    assert.equal(animations[0].files[0].data, diceAnimationGif(1, 1));
    assert.equal(animations[1].files[0].data, diceAnimationGif(1, 6));
    assert.notDeepEqual(
      animations[0].files[0].data,
      animations[1].files[0].data,
    );
    assert.deepEqual(
      finished.result.payouts.map((p) => p.balanceXp),
      [8000, 11900],
    );
    assert.equal(store.gameRecords(guildId).total.roundCount, 2);
  });

  it('preserves a vote revision during GIF upload without replaying that round animation', async () => {
    dice = [0, 0];
    const draw = await action('join', await create(), bob);
    let release,
      started,
      uploads = 0;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    discord.pvpMessage = async (row, body, files = []) => {
      if (isAnimation(files)) {
        uploads += 1;
        started();
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      sent.push({ row, body, files });
      return { id: '999999999999999999' };
    };
    const publishing = economy.pvp.publish(draw.id);
    await ready;
    await action('decide', draw, alice, 'double');
    release();
    await publishing;
    assert.equal(uploads, 1);
    assert.match(diceTexts(sent[1].body)[2], /묻고 더블 선택 완료/);
    assert.equal(economy.pvp.get(draw.id).notify_pending, 0);
  });

  it('resumes the remaining presentation time after restart without rerolling or uploading twice', async () => {
    const finished = await action('join', await create(), bob);
    store.database
      .prepare(
        'UPDATE xp_pvp_matches SET animation_pending=0, animation_until=?, message_id=? WHERE id=?',
      )
      .run(now + 1200, '999999999999999999', finished.id);
    await economy.close();
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      rng: () => assert.fail('A restored result was rerolled.'),
    });
    let duration;
    economy.pvp.wait = async (ms) => {
      duration = ms;
    };
    await assert.rejects(create(), { message: 'GAME_IN_PROGRESS' });
    await economy.pvp.publish(finished.id);
    assert.equal(duration, 1200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].files[0].name, 'pvp-dice-result.png');
    assert.equal(balance(bob), 10950);
    assert.equal(economy.pvp.get(finished.id).notify_pending, 0);
  });

  it('restores an unpublished animation after restart without redoing RNG or payout', async () => {
    const finished = await action('join', await create(), bob);
    await economy.close();
    economy = new XpEconomy(store, {
      guildId,
      discord,
      clock: () => now,
      rng: () => assert.fail('A committed dice result was rerolled.'),
    });
    let duration;
    economy.pvp.wait = async (ms) => {
      duration = ms;
    };
    await economy.pvp.publish(finished.id);
    assert.equal(duration, DICE_ANIMATION_MS);
    assert.equal(
      sent.filter((message) => isAnimation(message.files)).length,
      1,
    );
    assert.equal(
      sent[0].files[0].data,
      diceAnimationGif(finished.creatorRoll, finished.opponentRoll),
    );
    assert.equal(balance(bob), 10950);
    assert.equal(store.gameRecords(guildId).total.roundCount, 2);
  });

  it('does not revive animation locks when a participant leaves during upload', async () => {
    dice = [0, 0];
    const draw = await action('join', await create(), bob);
    let release, started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    discord.pvpMessage = async (row, body, files = []) => {
      if (isAnimation(files)) {
        started();
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      sent.push({ row, body, files });
      return { id: '999999999999999999' };
    };
    const publishing = economy.pvp.publish(draw.id);
    await ready;
    store.leave(guildId, alice, now);
    release();
    await publishing;
    const row = economy.pvp.get(draw.id);
    assert.equal(row.state, 'cancelled');
    assert.equal(row.animation_until, 0);
    assert.equal(row.notify_pending, 0);
    assert.equal(balance(bob), 10000);
    assert.deepEqual(sent[1].body.attachments, []);
    assert.equal(store.gameRecords(guildId).total.roundCount, 0);
  });

  it('releases abandoned completed leases at ten seconds and skips expired animation on retry', async () => {
    const finished = await action('join', await create(), bob);
    now += GAME_EXECUTION_TIMEOUT_MS - 1;
    await assert.rejects(create('oddEven', 1), { message: 'GAME_IN_PROGRESS' });
    now += 1;
    await create('oddEven', 1);
    await economy.pvp.publish(finished.id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].files[0].name, 'pvp-dice-result.png');
    assert.equal(economy.pvp.get(finished.id).animation_pending, 0);
  });

  it('logs failed GIF uploads and still publishes the settled result without replaying finance', async () => {
    const finished = await action('join', await create(), bob);
    let finals = 0;
    discord.pvpMessage = async (row, body, files = []) => {
      if (isAnimation(files)) throw new XpError('PVP_DICE_IMAGE_PERMISSION');
      finals += 1;
      assert.equal(body.attachments[0].filename, 'pvp-dice-result.png');
      return { id: '999999999999999999' };
    };
    await economy.pvp.publish(finished.id);
    assert.equal(finals, 1);
    assert.equal(economy.pvp.get(finished.id).notify_pending, 0);
    assert.equal(balance(bob), 10950);
    assert.equal(store.gameRecords(guildId).total.roundCount, 2);
    await create('oddEven', 1);
  });

  it('stores ending balances in both round snapshots and the audit, never using later wallet balances', async () => {
    const waiting = await action(
      'select',
      await create('oddEven', 100),
      alice,
      'odd',
    );
    const finished = await action('join', waiting, bob, 'odd');
    assert.deepEqual(
      finished.result.payouts.map((p) => p.balanceXp),
      [9900, 10085],
    );
    for (const row of store.database
      .prepare('SELECT snapshot_json FROM xp_game_rounds')
      .all())
      assert.deepEqual(JSON.parse(row.snapshot_json).result, finished.result);
    const audit = store.database
      .prepare("SELECT details_json FROM xp_audit WHERE action='pvp.complete'")
      .get();
    assert.deepEqual(
      JSON.parse(audit.details_json).payouts,
      finished.result.payouts,
    );
    adjust(bob, 1000000);
    const description = pvpMessage(
      economy.pvp.view(economy.pvp.get(finished.id)),
    ).embeds[0].description;
    assert.ok(
      description.indexOf('**경험치 변동:** ') <
        description.indexOf('**잔여 경험치:** '),
    );
    assert.ok(
      description.includes(
        `**잔여 경험치:** <@${alice}>: 9,900 xp\n<@${bob}>: 10,085 xp`,
      ),
    );
    const legacy = {
      ...finished,
      result: {
        ...finished.result,
        payouts: finished.result.payouts.map((person) => {
          const legacy = { ...person };
          delete legacy.balanceXp;
          return legacy;
        }),
      },
    };
    assert.match(
      pvpMessage(legacy).embeds[0].description,
      /잔여 경험치 기록이 없습니다/,
    );
    assert.throws(() => XP_KO.pvpBalance(alice, null), TypeError);
    assert.throws(() => XP_KO.pvpBalance(alice, -1), TypeError);
  });

  it('shows exact integer remaining XP on a small draw', async () => {
    adjust(alice, -9999000);
    dice = [0, 0];
    const draw = await action('join', await create('dice', 1), bob);
    const finished = await action('decide', draw, alice, 'draw');
    assert.equal(finished.result.payouts[0].balanceXp, 1);
    assert.equal(store.member(guildId, alice).xp_milli, 1000);
    const texts = diceTexts(pvpMessage(finished));
    assert.doesNotMatch(texts[2], /-0(?:\.05)? xp/);
    assert.match(texts[2], /<@\d+>: 1 xp/);
  });

  it('migrates schema10 matches without changing preexisting values or any other tables', async () => {
    const match = await create('oddEven', 100);
    const db = store.database;
    db.exec(
      'ALTER TABLE xp_pvp_matches DROP COLUMN animation_pending; ALTER TABLE xp_pvp_matches DROP COLUMN animation_until; ALTER TABLE xp_pvp_matches DROP COLUMN test_mode; DROP TABLE xp_rps_rounds; PRAGMA user_version=10;',
    );
    const before = db.prepare('SELECT * FROM xp_pvp_matches').all();
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name!='xp_pvp_matches'",
      )
      .all();
    const other = tables.map(({ name }) =>
      db.prepare(`SELECT * FROM "${name}"`).all(),
    );
    migrateXpDatabase(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 37);
    const migrated = db.prepare('SELECT * FROM xp_pvp_matches').all();
    assert.deepEqual(
      migrated.map((person) => {
        const row = { ...person };
        delete row.animation_pending;
        delete row.animation_until;
        delete row.test_mode;
        return row;
      }),
      before.map((row) => ({ ...row })),
    );
    assert.ok(
      migrated.every(
        (row) => row.animation_pending === 0 && row.animation_until === 0,
      ),
    );
    assert.deepEqual(
      tables.map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all()),
      other,
    );
    await assert.rejects(create(), { message: 'GAME_IN_PROGRESS' });
    await action('cancel', match, alice);
    migrateXpDatabase(db);
  });

  it('rolls back all schema11 changes if its second column alteration fails', () => {
    const db = store.database;
    db.exec(
      'ALTER TABLE xp_pvp_matches DROP COLUMN animation_pending; ALTER TABLE xp_pvp_matches DROP COLUMN test_mode; DROP TABLE xp_rps_rounds; PRAGMA user_version=10;',
    );
    const columns = db.prepare('PRAGMA table_info(xp_pvp_matches)').all();
    assert.throws(() => migrateXpDatabase(db), /duplicate column/);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 10);
    assert.deepEqual(
      db.prepare('PRAGMA table_info(xp_pvp_matches)').all(),
      columns,
    );
    assert.equal(balance(alice), 10000);
    db.exec('ALTER TABLE xp_pvp_matches DROP COLUMN animation_until;');
    migrateXpDatabase(db);
  });
});

describe('Durable PVP Discord transport', () => {
  const adapter = (rest) =>
    createXpDiscord(
      {
        isReady: () => true,
        guilds: { cache: new Map([[guildId, { available: true }]]) },
        rest,
      },
      guildId,
    );
  const match = { id: 'a'.repeat(22), channel_id: channelId, revision: 1 };
  const diceMatch = {
    ...match,
    game: 'dice',
    state: 'completed',
    creatorId: alice,
    opponentId: bob,
    creatorRoll: 1,
    opponentRoll: 6,
    feePercent: 5,
    drawFeePercent: 5,
    amountXp: 100,
    result: {
      winnerId: bob,
      payouts: [
        { userId: alice, netXp: -100, balanceXp: 9900 },
        { userId: bob, netXp: 95, balanceXp: 10095 },
      ],
    },
  };

  it('reports unsupported or inaccessible PVP channels without masking unexpected transport errors', async () => {
    const discord = adapter({});
    discord.raffleChannel = async () => {
      throw new XpError('RAFFLE_CHANNEL');
    };
    await assert.rejects(discord.pvpChannel(channelId), {
      message: 'PVP_CHANNEL',
    });
    discord.raffleChannel = async () => {
      throw new Error('offline');
    };
    await assert.rejects(discord.pvpChannel(channelId), /offline/);
  });

  it('uses stable revision-specific nonces for deduplicated public messages', async () => {
    const nonces = [];
    const discord = adapter({
      post: async (path, options) => {
        assert.equal(path, `/channels/${channelId}/messages`);
        assert.equal(options.body.enforce_nonce, true);
        nonces.push(options.body.nonce);
        return { id: '999999999999999999' };
      },
    });
    await discord.pvpMessage(match, { content: 'PVP' });
    await discord.pvpMessage(match, { content: 'PVP' });
    await discord.pvpMessage({ ...match, revision: 2 }, { content: 'PVP' });
    assert.match(nonces[0], /^[a-f0-9]{24}$/);
    assert.equal(nonces[0], nonces[1]);
    assert.notEqual(nonces[1], nonces[2]);
  });

  it('clears legacy content and embeds on V2 edits without adding them to reposts or mutating the message', async () => {
    const body = pvpMessage(diceMatch);
    const files = pvpMessageFiles(diceMatch);
    const original = JSON.stringify(body);
    let deleted = false,
      posts = 0;
    const discord = adapter({
      patch: async (path, options) => {
        assert.equal(path, `/channels/${channelId}/messages/old`);
        assert.equal(options.body.content, null);
        assert.deepEqual(options.body.embeds, []);
        assert.equal(options.body.flags, MessageFlags.IsComponentsV2);
        assert.deepEqual(options.body.components, body.components);
        assert.deepEqual(options.body.allowed_mentions, body.allowed_mentions);
        assert.equal(options.files, files);
        if (deleted)
          throw Object.assign(new Error('Deleted.'), { code: 10008 });
        return { id: 'old' };
      },
      post: async (path, options) => {
        posts += 1;
        assert.equal(path, `/channels/${channelId}/messages`);
        diceParts(options.body);
        assert.equal(options.files, files);
        return { id: 'new' };
      },
    });
    assert.equal(
      (
        await discord.pvpMessage(
          { ...diceMatch, message_id: 'old' },
          body,
          files,
        )
      ).id,
      'old',
    );
    deleted = true;
    assert.equal(
      (
        await discord.pvpMessage(
          { ...diceMatch, message_id: 'old' },
          body,
          files,
        )
      ).id,
      'new',
    );
    assert.equal(posts, 1);
    assert.equal(JSON.stringify(body), original);
  });

  it('separates V2 nonces from legacy messages and retains phase and revision deduplication', async () => {
    const nonces = [];
    const discord = adapter({
      post: async (path, options) => {
        nonces.push(options.body.nonce);
        return { id: '999999999999999999' };
      },
    });
    const body = pvpMessage(diceMatch);
    const files = pvpMessageFiles(diceMatch);
    await discord.pvpMessage(diceMatch, { content: 'legacy' }, files);
    await discord.pvpMessage(diceMatch, body, files);
    await discord.pvpMessage(diceMatch, body, files);
    await discord.pvpMessage({ ...diceMatch, revision: 2 }, body, files);
    const animation = pvpRollingMessage(diceMatch);
    await discord.pvpMessage(diceMatch, animation.body, animation.files);
    assert.notEqual(nonces[0], nonces[1]);
    assert.equal(nonces[1], nonces[2]);
    assert.notEqual(nonces[2], nonces[3]);
    assert.notEqual(nonces[1], nonces[4]);
  });

  it('checks Attach Files only for dice and reports denied permissions before creation', async () => {
    const discord = createXpDiscord(
      {
        isReady: () => true,
        guilds: {
          cache: new Map([[guildId, { available: true, members: { me: {} } }]]),
        },
      },
      guildId,
    );
    discord.raffleChannel = async () => ({
      permissionsFor: () => ({ has: () => false }),
    });
    await discord.pvpChannel(channelId, 'oddEven');
    await assert.rejects(discord.pvpChannel(channelId, 'dice'), {
      message: 'PVP_DICE_IMAGE_PERMISSION',
    });
    discord.raffleChannel = async () => ({
      permissionsFor: () => ({ has: () => true }),
    });
    await discord.pvpChannel(channelId, 'dice');
  });

  it('forwards GIF files to Discord and separates animation/result nonces at the same revision', async () => {
    const nonces = [];
    const files = [{ name: 'pvp-dice.gif', data: Buffer.from('GIF89a') }];
    const discord = adapter({
      post: async (path, options) => {
        nonces.push(options.body.nonce);
        assert.equal(options.files.length, nonces.length === 1 ? 1 : 0);
        return { id: '999999999999999999' };
      },
      patch: async (path, options) => {
        assert.equal(options.files, files);
        return { id: '999999999999999999' };
      },
    });
    await discord.pvpMessage(
      match,
      { attachments: [{ id: '0', filename: 'pvp-dice.gif' }] },
      files,
    );
    await discord.pvpMessage(match, { attachments: [] });
    assert.notEqual(nonces[0], nonces[1]);
    await discord.pvpMessage({ ...match, message_id: 'old' }, {}, files);
  });

  it('uses result nonces for PNG uploads and GIF nonces only for animation, even after message deletion', async () => {
    const nonces = [];
    const png = [{ name: 'pvp-dice-result.png', data: diceResultImage(2, 6) }];
    const gif = [{ name: 'pvp-dice.gif', data: diceAnimationGif(2, 6) }];
    const discord = adapter({
      post: async (path, options) => {
        nonces.push(options.body.nonce);
        return { id: '999999999999999999' };
      },
      patch: async () => {
        throw Object.assign(new Error('Deleted.'), { code: 10008 });
      },
    });
    await discord.pvpMessage(match, {}, gif);
    await discord.pvpMessage(match, {}, png);
    await discord.pvpMessage({ ...match, message_id: 'old' }, {}, png);
    await discord.pvpMessage(match, {});
    assert.notEqual(nonces[0], nonces[1]);
    assert.equal(nonces[1], nonces[2]);
    assert.equal(nonces[2], nonces[3]);
  });

  it('reposts deleted messages but never treats other Discord failures as successful delivery', async () => {
    let posts = 0;
    const rest = {
      patch: async () => {
        throw Object.assign(new Error('deleted'), { code: 10008 });
      },
      post: async () => {
        posts += 1;
        return { id: '999999999999999999' };
      },
    };

    const discord = adapter(rest);
    assert.equal(
      (
        await discord.pvpMessage(
          { ...match, message_id: 'old' },
          { content: 'PVP' },
        )
      ).id,
      '999999999999999999',
    );
    rest.patch = async () => {
      throw new Error('offline');
    };
    await assert.rejects(
      discord.pvpMessage({ ...match, message_id: 'old' }, { content: 'PVP' }),
      /offline/,
    );
    assert.equal(posts, 1);
  });
});
