import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';
import {
  drawPvpDice,
  pvpFeeMilli,
  XP_PVP_GAMES,
  GAME_EXECUTION_TIMEOUT_MS,
} from './xp-games.js';
import { pvpMessage, pvpMessageFiles, pvpRollingMessage } from './xp-pvp-ui.js';
import { DICE_ANIMATION_MS } from './xp-dice-image.js';

const active = (row) => ['selection', 'waiting', 'draw'].includes(row.state);
const fail = (code) => {
  throw new XpError(code);
};
const participants = (row) => [
  {
    userId: row.creator_id,
    generation: row.creator_generation,
    reset_version: row.creator_reset_version,
  },
  ...(row.opponent_id
    ? [
        {
          userId: row.opponent_id,
          generation: row.opponent_generation,
          reset_version: row.opponent_reset_version,
        },
      ]
    : []),
];

function cancelMatch(store, row, timestamp, reason) {
  return store.transaction(() => {
    const current = store.database
      .prepare('SELECT * FROM xp_pvp_matches WHERE id = ? AND guild_id = ?')
      .get(row.id, row.guild_id);
    if (!active(current)) return;
    store.database
      .prepare(
        `
      UPDATE xp_pvp_matches SET state = 'cancelled', revision = revision + 1,
        notify_pending = ?, next_attempt_at = 0, animation_pending = 0, animation_until = 0,
        updated_at = ? WHERE id = ?
    `,
      )
      .run(Number(current.state !== 'selection'), timestamp, current.id);
    const refunds = participants(current).map((person) => {
      const result = store.refundXp(
        current.guild_id,
        person.userId,
        current.amount_xp * 1000,
        `pvp:${current.id}:refund`,
        person.reset_version,
        timestamp,
      );
      return { userId: person.userId, refundXp: result.delta_milli / 1000 };
    });
    const result = { type: 'cancelled', reason, refunds };
    store.database
      .prepare('UPDATE xp_pvp_matches SET result_json = ? WHERE id = ?')
      .run(JSON.stringify(result), current.id);
    store.database
      .prepare(
        `
      INSERT INTO xp_audit (guild_id, actor_id, action, details_json, created_at)
      VALUES (?, ?, 'pvp.cancel', ?, ?)
    `,
      )
      .run(
        current.guild_id,
        current.creator_id,
        JSON.stringify({ id: current.id, ...result }),
        timestamp,
      );
  });
}

export function cancelMemberPvp(store, guildId, userId, timestamp, reason) {
  const rows = store.database
    .prepare(
      `
    SELECT * FROM xp_pvp_matches WHERE guild_id = ? AND state IN ('selection', 'waiting', 'draw')
      AND (creator_id = ? OR opponent_id = ?)
  `,
    )
    .all(guildId, userId, userId);
  for (const row of rows) cancelMatch(store, row, timestamp, reason);
}

export function cancelGuildPvp(store, guildId, timestamp, reason) {
  const rows = store.database
    .prepare(
      "SELECT * FROM xp_pvp_matches WHERE guild_id = ? AND state IN ('selection', 'waiting', 'draw')",
    )
    .all(guildId);
  for (const row of rows) cancelMatch(store, row, timestamp, reason);
  return rows.length;
}

export class XpPvp {
  constructor(economy) {
    this.e = economy;
    this.db = economy.db;
    this.publishing = new Map();
    this.wait = wait;
  }

  get(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{22}$/.test(id))
      fail('PVP_NOT_FOUND');
    const row = this.db
      .prepare('SELECT * FROM xp_pvp_matches WHERE id = ? AND guild_id = ?')
      .get(id, this.e.guildId);
    if (!row) fail('PVP_NOT_FOUND');
    return row;
  }

  view(row) {
    const config = JSON.parse(row.snapshot_json);
    return {
      id: row.id,
      guildId: row.guild_id,
      channelId: row.channel_id,
      messageId: row.message_id,
      game: row.game,
      state: row.state,
      testMode: Boolean(row.test_mode),
      amountXp: row.amount_xp,
      creatorId: row.creator_id,
      opponentId: row.opponent_id,
      deadline: row.deadline,
      roundIndex: row.round_index,
      revision: row.revision,
      animationUntil: row.animation_until,
      feePercent: config.feePercent,
      drawFeePercent: config.drawFeePercent,
      creatorDouble: Boolean(row.creator_double),
      opponentDouble: Boolean(row.opponent_double),
      ...(['draw', 'completed'].includes(row.state) && row.game === 'dice'
        ? { creatorRoll: row.creator_roll, opponentRoll: row.opponent_roll }
        : {}),
      result: row.result_json ? JSON.parse(row.result_json) : null,
      deliveryPending: Boolean(row.notify_pending && row.error_code),
    };
  }

  commit(action, actor, input, work) {
    const result = this.e.request(action, actor, input, work);
    return this.view(this.get(result.id));
  }

  validMembers(row) {
    return participants(row).every((person) => {
      const stored = this.e.store.member(this.e.guildId, person.userId);
      return (
        stored?.active &&
        stored.generation === person.generation &&
        stored.reset_version === person.reset_version
      );
    });
  }

  advance(row) {
    if (!active(row)) fail('PVP_CLOSED');
    if (participants(row).some((person) => this.e.casino.get(person.userId)))
      cancelMatch(this.e.store, row, this.e.clock(), 'CASINO_BANNED');
    else if (!this.validMembers(row))
      cancelMatch(this.e.store, row, this.e.clock(), 'MEMBER_CHANGED');
    else if (
      !row.test_mode &&
      !this.e.store.settings(this.e.guildId, 'games').value[row.game].enabled
    )
      cancelMatch(this.e.store, row, this.e.clock(), 'DISABLED');
    else if (row.deadline <= this.e.clock()) {
      if (row.state === 'draw') this.settle(row, null);
      else cancelMatch(this.e.store, row, this.e.clock(), 'TIMEOUT');
    } else return true;
    return false;
  }

  access(actor, config) {
    this.e.casino.assertAllowed(actor);
    if (
      config.allowedRoleIds.length &&
      !config.allowedRoleIds.some((id) => actor.roleIds.includes(id))
    )
      fail('GAME_RESTRICTED');
  }

  phase(row, input, states) {
    if (!states.includes(row.state)) fail('PVP_CLOSED');
    if (input.channelId !== row.channel_id) fail('GAME_RESTRICTED');
    if (
      !Number.isSafeInteger(input.roundIndex) ||
      input.roundIndex !== row.round_index
    )
      fail('PVP_STALE_ROUND');
  }

  async execute(action, actor, input) {
    if (action !== 'pvp.cancel') this.e.casino.assertAllowed(actor);
    const allowed =
      action === 'pvp.create'
        ? ['key', 'game', 'amount', 'channelId']
        : ['key', 'id', 'channelId', 'roundIndex', 'choice'];
    if (Object.keys(input).some((key) => !allowed.includes(key)))
      fail('INVALID_TRANSACTION');
    if (action === 'pvp.create') return this.create(actor, input);
    const initial = this.get(input.id);
    if (initial.test_mode && actor.userId !== initial.creator_id)
      fail('PVP_OWNER_ONLY');
    if (action === 'pvp.join' && actor.userId === initial.creator_id)
      fail('PVP_SELF');
    if (
      action === 'pvp.decide' &&
      ![initial.creator_id, initial.opponent_id].includes(actor.userId)
    )
      fail('PVP_PARTICIPANT_ONLY');
    if (action === 'pvp.join' || action === 'pvp.decide') {
      const otherId =
        actor.userId === initial.creator_id
          ? initial.opponent_id
          : initial.creator_id;
      if (otherId) {
        try {
          await this.e.trusted(otherId);
        } catch (error) {
          if (
            !(
              error instanceof XpError &&
              ['INVALID_MEMBER', 'STALE_MEMBER'].includes(error.code)
            )
          )
            throw error;
          cancelMatch(
            this.e.store,
            this.get(input.id),
            this.e.clock(),
            'MEMBER_CHANGED',
          );
          return this.view(this.get(input.id));
        }
      }
    }
    return this.commit(action, actor, input, () => {
      if (action !== 'pvp.cancel') this.e.casino.assertAllowed(actor);
      const row = this.get(input.id);
      const config = JSON.parse(row.snapshot_json);
      if (action === 'pvp.select') {
        if (actor.userId !== row.creator_id) fail('PVP_OWNER_ONLY');
        this.phase(row, input, ['selection']);
        if (row.game !== 'oddEven' || !['odd', 'even'].includes(input.choice))
          fail('INVALID_CHOICE');
        if (this.advance(row)) {
          this.db
            .prepare(
              `
          UPDATE xp_pvp_matches SET creator_choice = ?, state = 'waiting', deadline = ?,
            revision = revision + 1, notify_pending = 1, next_attempt_at = 0, updated_at = ? WHERE id = ?
        `,
            )
            .run(
              input.choice,
              this.e.clock() + config.waitSeconds * 1000,
              this.e.clock(),
              row.id,
            );
          if (row.test_mode) {
            const guess = this.e.rng(2);
            if (![0, 1].includes(guess)) fail('INVALID_RANDOM');
            this.settle(
              this.get(row.id),
              ['odd', 'even'][guess] === input.choice ? 'npc' : row.creator_id,
            );
          }
        }
      } else if (action === 'pvp.join') {
        if (actor.userId === row.creator_id) fail('PVP_SELF');
        this.phase(row, input, ['waiting']);
        if (
          row.game === 'oddEven'
            ? !['odd', 'even'].includes(input.choice)
            : input.choice !== undefined
        )
          fail('INVALID_CHOICE');
        this.access(actor, config);
        if (this.advance(row)) {
          this.e.assertGameIdle(actor.userId);
          const member = this.e.assertGeneration(actor);
          if (member.xp_milli < row.amount_xp * 1000) fail('INVALID_BALANCE');
          this.capacity(
            [row.creator_id, actor.userId],
            row.amount_xp,
            config.feePercent,
          );
          this.db
            .prepare(
              `
            UPDATE xp_pvp_matches SET opponent_id = ?, opponent_generation = ?,
              opponent_reset_version = ? WHERE id = ?
          `,
            )
            .run(actor.userId, member.generation, member.reset_version, row.id);
          this.e.change(
            actor.userId,
            -row.amount_xp * 1000,
            'game_bet',
            `pvp:${row.id}:bet:1`,
            member,
          );
          const matched = this.get(row.id);
          if (row.game === 'dice') this.roll(matched);
          else
            this.settle(
              matched,
              input.choice === row.creator_choice
                ? actor.userId
                : row.creator_id,
            );
        }
      } else if (action === 'pvp.decide') {
        if (![row.creator_id, row.opponent_id].includes(actor.userId))
          fail('PVP_PARTICIPANT_ONLY');
        this.phase(row, input, ['draw']);
        if (!['double', 'draw'].includes(input.choice)) fail('INVALID_CHOICE');
        if (this.advance(row)) {
          if (input.choice === 'draw') this.settle(row, null);
          else {
            const field =
              actor.userId === row.creator_id
                ? 'creator_double'
                : 'opponent_double';
            if (row[field]) fail('PVP_ALREADY_CHOSEN');
            this.db
              .prepare(
                `
              UPDATE xp_pvp_matches SET ${field} = 1, revision = revision + 1,
                notify_pending = 1, next_attempt_at = 0, updated_at = ? WHERE id = ?
            `,
              )
              .run(this.e.clock(), row.id);
            const next = this.get(row.id);
            if (next.creator_double && next.opponent_double) this.double(next);
          }
        }
      } else if (action === 'pvp.cancel') {
        if (actor.userId !== row.creator_id) fail('PVP_OWNER_ONLY');
        this.phase(row, input, ['selection', 'waiting']);
        if (this.advance(row))
          cancelMatch(this.e.store, row, this.e.clock(), 'HOST_CANCELLED');
      } else fail('INVALID_ACTION');
      return { id: row.id };
    });
  }

  async create(actor, input) {
    const requestedAmount = this.e.parseAmount(input.amount, 'INVALID_BET');
    if (
      !XP_PVP_GAMES.includes(input.game) ||
      typeof input.channelId !== 'string' ||
      !/^\d{17,20}$/.test(input.channelId)
    )
      fail('INVALID_BET');
    const config = this.e.store.settings(this.e.guildId, 'games').value[
      input.game
    ];
    const testMode = this.e.gameTestMode(config, actor.userId);
    if (!testMode) await this.e.discord.pvpChannel(input.channelId, input.game);
    return this.commit('pvp.create', actor, input, () => {
      const settings = this.e.store.settings(this.e.guildId, 'games');
      const config = settings.value[input.game];
      const privateTest = this.e.gameTestMode(config, actor.userId);
      this.access(actor, config);
      if (
        config.allowedChannelIds.length &&
        !config.allowedChannelIds.includes(input.channelId)
      )
        fail('GAME_RESTRICTED');
      this.e.assertGameIdle(actor.userId);
      const member = this.e.assertGeneration(actor);
      const amount = this.e.resolveAmount(
        member,
        requestedAmount,
        config.maxBetXp,
      );
      if (amount < config.minBetXp || amount > config.maxBetXp)
        fail('INVALID_BET');
      if (member.xp_milli < amount * 1000) fail('INVALID_BALANCE');
      this.capacity([actor.userId], amount, config.feePercent);
      const id = randomBytes(11).toString('hex');
      const now = this.e.clock();
      this.db
        .prepare(
          `
        INSERT INTO xp_pvp_matches
          (id, guild_id, channel_id, game, creator_id, creator_generation, creator_reset_version,
           amount_xp, settings_version, snapshot_json, state, deadline, notify_pending, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          id,
          this.e.guildId,
          input.channelId,
          input.game,
          actor.userId,
          member.generation,
          member.reset_version,
          amount,
          settings.version,
          JSON.stringify(config),
          input.game === 'oddEven' ? 'selection' : 'waiting',
          now + config.waitSeconds * 1000,
          Number(input.game === 'dice'),
          now,
          now,
        );
      this.e.change(
        actor.userId,
        -amount * 1000,
        'game_bet',
        `pvp:${id}:bet:1`,
        member,
      );
      this.e.audit(actor.userId, 'pvp.create', {
        id,
        game: input.game,
        amountXp: amount,
      });
      if (privateTest) {
        this.db
          .prepare('UPDATE xp_pvp_matches SET test_mode=1 WHERE id=?')
          .run(id);
        if (input.game === 'dice') this.roll(this.get(id));
      }
      return { id };
    });
  }

  double(row) {
    const people = participants(row);
    const amounts = people.map((person) => {
      const member = this.e.store.member(this.e.guildId, person.userId);
      return BigInt(member.xp_milli) / 1000n + BigInt(row.amount_xp);
    });
    const amount = Number(
      [BigInt(row.amount_xp) * 2n, ...amounts, 4503599627370n].reduce(
        (lowest, next) => (next < lowest ? next : lowest),
      ),
    );
    this.capacity(
      people.map((person) => person.userId),
      amount,
      JSON.parse(row.snapshot_json).feePercent,
    );
    this.db
      .prepare(
        `
      UPDATE xp_pvp_matches SET amount_xp = ?, round_index = round_index + 1,
        creator_double = 0, opponent_double = 0 WHERE id = ?
    `,
      )
      .run(amount, row.id);
    for (const person of people)
      this.e.change(
        person.userId,
        -(amount - row.amount_xp) * 1000,
        'game_bet',
        `pvp:${row.id}:bet:${row.round_index + 1}`,
        person,
      );
    this.roll(this.get(row.id));
  }

  capacity(userIds, amountXp, feePercent) {
    const gain = amountXp * 1000 - pvpFeeMilli(amountXp * 1000, feePercent);
    for (const userId of userIds) {
      const member = this.e.store.member(this.e.guildId, userId);
      const reserved = this.e.store.reservedPvpMilli(
        this.e.guildId,
        userId,
        member.reset_version,
      );
      if (
        BigInt(member.xp_milli) + BigInt(reserved) + BigInt(gain) >
        BigInt(Number.MAX_SAFE_INTEGER)
      )
        fail('INVALID_BALANCE');
    }
  }

  roll(row) {
    const [creator, opponent] = drawPvpDice(this.e.rng);
    const rolls = [
      ...JSON.parse(row.rolls_json),
      {
        round: row.round_index,
        amountXp: row.amount_xp,
        creator,
        opponent,
      },
    ];
    this.db
      .prepare(
        `
      UPDATE xp_pvp_matches SET creator_roll = ?, opponent_roll = ?, rolls_json = ?,
        animation_pending = 1, animation_until = ? WHERE id = ?
    `,
      )
      .run(
        creator,
        opponent,
        JSON.stringify(rolls),
        this.e.clock() + GAME_EXECUTION_TIMEOUT_MS,
        row.id,
      );
    if (creator !== opponent)
      this.settle(
        this.get(row.id),
        creator > opponent ? row.creator_id : (row.opponent_id ?? 'npc'),
      );
    else {
      const config = JSON.parse(row.snapshot_json);
      this.db
        .prepare(
          `
        UPDATE xp_pvp_matches SET state = 'draw', deadline = ?, revision = revision + 1,
          notify_pending = 1, next_attempt_at = 0, updated_at = ? WHERE id = ?
      `,
        )
        .run(
          this.e.clock() +
            GAME_EXECUTION_TIMEOUT_MS +
            config.decisionSeconds * 1000,
          this.e.clock(),
          row.id,
        );
      if (row.test_mode)
        this.db
          .prepare('UPDATE xp_pvp_matches SET opponent_double=1 WHERE id=?')
          .run(row.id);
    }
  }

  settle(row, winnerId) {
    const config = JSON.parse(row.snapshot_json);
    const stake = row.amount_xp * 1000;
    const fee = pvpFeeMilli(
      stake,
      winnerId ? config.feePercent : config.drawFeePercent,
    );
    const payouts = participants(row).map((person) => {
      const paid = winnerId
        ? person.userId === winnerId
          ? stake * 2 - fee
          : 0
        : stake - fee;
      return {
        ...person,
        payoutMilli: paid,
        userId: person.userId,
        netXp: (paid - stake) / 1000,
      };
    });
    const result = {
      type: winnerId ? 'win' : 'draw',
      winnerId,
      feeXp: (fee * (winnerId ? 1 : payouts.length)) / 1000,
      ...(row.game === 'oddEven' ? { answer: row.creator_choice } : {}),
      payouts: payouts.map(({ userId, payoutMilli, netXp }) => ({
        userId,
        payoutXp: payoutMilli / 1000,
        netXp,
      })),
    };
    this.db
      .prepare(
        `
      UPDATE xp_pvp_matches SET state = 'completed', result_json = ?, revision = revision + 1,
        notify_pending = 1, next_attempt_at = 0, updated_at = ? WHERE id = ?
    `,
      )
      .run(JSON.stringify(result), this.e.clock(), row.id);
    for (const person of payouts) {
      this.e.change(
        person.userId,
        person.payoutMilli,
        'game_payout',
        `pvp:${row.id}:payout`,
        person,
      );
    }
    for (const person of result.payouts)
      person.balanceXp = this.e.store.profile(this.e.guildId, person.userId).xp;
    this.db
      .prepare('UPDATE xp_pvp_matches SET result_json = ? WHERE id = ?')
      .run(JSON.stringify(result), row.id);
    for (const person of payouts) {
      this.db
        .prepare(
          `
        INSERT INTO xp_game_rounds
          (guild_id, user_id, game, amount_xp, payout_milli, outcome, choice, settings_version,
           snapshot_json, generation, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          this.e.guildId,
          person.userId,
          row.game,
          row.amount_xp,
          person.payoutMilli,
          winnerId ? (person.userId === winnerId ? 'win' : 'lose') : 'draw',
          row.game === 'oddEven' && person.userId === row.creator_id
            ? row.creator_choice
            : null,
          row.settings_version,
          JSON.stringify({
            ...config,
            testMode: Boolean(row.test_mode),
            matchId: row.id,
            rolls: JSON.parse(row.rolls_json),
            result,
          }),
          person.generation,
          this.e.clock(),
        );
    }
    this.e.audit(row.creator_id, 'pvp.complete', {
      id: row.id,
      game: row.game,
      amountXp: row.amount_xp,
      ...result,
    });
  }

  publish(id) {
    if (this.publishing.has(id)) return this.publishing.get(id);
    const pending = this.publishOnce(id).finally(() =>
      this.publishing.delete(id),
    );
    this.publishing.set(id, pending);
    return pending;
  }

  async publishOnce(id) {
    let row = this.get(id);
    if (row.test_mode) {
      const deadline =
        row.game === 'dice'
          ? this.e.clock() +
            JSON.parse(row.snapshot_json).decisionSeconds * 1000
          : row.deadline;
      this.db
        .prepare(
          `
        UPDATE xp_pvp_matches SET notify_pending=0,animation_pending=0,animation_until=0,
          deadline=CASE WHEN state='draw' THEN ? ELSE deadline END WHERE id=?
      `,
        )
        .run(deadline, id);
      return;
    }
    if (!row.notify_pending) return;
    try {
      this.e.assertAvailable();
      const decisionMs =
        row.game === 'dice'
          ? JSON.parse(row.snapshot_json).decisionSeconds * 1000
          : 0;
      if (
        row.game === 'dice' &&
        row.animation_pending &&
        row.animation_until > this.e.clock()
      ) {
        try {
          const animation = pvpRollingMessage(this.view(row));
          const message = await this.e.discord.pvpMessage(
            row,
            animation.body,
            animation.files,
          );
          this.e.assertAvailable();
          this.db
            .prepare(
              `
            UPDATE xp_pvp_matches SET message_id = ?,
              animation_pending = CASE WHEN round_index = ? AND state IN ('draw', 'completed')
                THEN 0 ELSE animation_pending END,
              animation_until = CASE WHEN round_index = ? AND state IN ('draw', 'completed')
                THEN ? ELSE animation_until END,
              deadline = CASE WHEN round_index = ? AND state = 'draw'
                THEN ? ELSE deadline END WHERE id = ?
          `,
            )
            .run(
              message.id,
              row.round_index,
              row.round_index,
              this.e.clock() + DICE_ANIMATION_MS,
              row.round_index,
              this.e.clock() + DICE_ANIMATION_MS + decisionMs,
              id,
            );
        } catch (error) {
          recordXpDiagnostic(
            this.e.store,
            this.e.guildId,
            {
              source: 'pvp',
              code: 'DICE_ANIMATION_FAILED',
              level: 'warning',
              matchId: String(id),
              game: row.game,
              round: row.round_index,
              phase: 'animation',
              channelId: row.channel_id,
            },
            error,
          );
          this.db
            .prepare(
              `
            UPDATE xp_pvp_matches SET animation_pending = 0, animation_until = 0,
              deadline = CASE WHEN state = 'draw' THEN ? ELSE deadline END
            WHERE id = ? AND round_index = ?
          `,
            )
            .run(this.e.clock() + decisionMs, id, row.round_index);
        }
        const latest = this.get(id);
        if (latest.round_index !== row.round_index) return;
        row = latest;
      }
      if (
        row.game === 'dice' &&
        !row.animation_pending &&
        row.animation_until > this.e.clock()
      )
        await this.wait(row.animation_until - this.e.clock());
      this.e.assertAvailable();
      row = this.get(id);
      if (row.animation_pending && row.animation_until > this.e.clock()) return;
      if (row.animation_pending) {
        this.db
          .prepare(
            `
          UPDATE xp_pvp_matches SET animation_pending = 0, animation_until = 0,
            deadline = CASE WHEN state = 'draw' THEN ? ELSE deadline END WHERE id = ?
        `,
          )
          .run(this.e.clock() + decisionMs, id);
        row = this.get(id);
      }
      const view = this.view(row);
      const message = await this.e.discord.pvpMessage(
        row,
        pvpMessage(view),
        pvpMessageFiles(view),
      );
      this.e.assertAvailable();
      this.db
        .prepare(
          `
        UPDATE xp_pvp_matches SET message_id = ?, notify_pending = CASE WHEN revision = ? THEN 0 ELSE 1 END,
          animation_pending = CASE WHEN revision = ? THEN 0 ELSE animation_pending END,
          animation_until = CASE WHEN revision = ? THEN 0 ELSE animation_until END,
          error_code = NULL, next_attempt_at = 0 WHERE id = ?
      `,
        )
        .run(message.id, row.revision, row.revision, row.revision, id);
    } catch (error) {
      recordXpDiagnostic(
        this.e.store,
        this.e.guildId,
        {
          source: 'pvp',
          code: 'PVP_NOTIFICATION_FAILED',
          level: error instanceof XpError ? 'warning' : 'error',
          matchId: String(id),
          phase: 'notification',
        },
        error,
      );
      this.db
        .prepare(
          `
        UPDATE xp_pvp_matches SET error_code = 'DISCORD_UNAVAILABLE', next_attempt_at = ? WHERE id = ?
      `,
        )
        .run(this.e.clock() + 10000, id);
    }
  }

  async tick() {
    const rows = this.db
      .prepare(
        `
      SELECT * FROM xp_pvp_matches WHERE guild_id = ? AND state IN ('selection', 'waiting', 'draw')
    `,
      )
      .all(this.e.guildId);
    for (const row of rows) {
      try {
        this.e.store.transaction(() => this.advance(this.get(row.id)));
      } catch (error) {
        recordXpDiagnostic(
          this.e.store,
          this.e.guildId,
          {
            source: 'pvp',
            code: 'PVP_PROCESSING_FAILED',
            level: 'error',
            matchId: String(row.id),
            game: row.game,
            state: row.state,
            phase: 'advance',
          },
          error,
        );
        this.db
          .prepare(
            "UPDATE xp_pvp_matches SET error_code = 'PROCESSING_FAILED' WHERE id = ?",
          )
          .run(row.id);
      }
    }
    const notifications = this.db
      .prepare(
        `
      SELECT id FROM xp_pvp_matches WHERE guild_id = ? AND notify_pending = 1 AND next_attempt_at <= ?
      ORDER BY next_attempt_at, id LIMIT 10
    `,
      )
      .all(this.e.guildId, this.e.clock());
    for (const { id } of notifications) await this.publish(id);
  }
}
