import { randomBytes } from 'node:crypto';
import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';
import {
  drawRps,
  RPS_FEE_PERCENT,
  roundedGamePayout,
  roundedXpFeeMilli,
} from './xp-games.js';

const active = (row) => ['choosing', 'revealing', 'draw'].includes(row.state);
const decisionMs = 300000;
const fail = (code) => {
  throw new XpError(code);
};

function cancel(store, row, timestamp, reason) {
  return store.transaction(() => {
    const current = store.database
      .prepare('SELECT * FROM xp_rps_rounds WHERE id=?')
      .get(row.id);
    if (!active(current)) return false;
    store.database
      .prepare(
        "UPDATE xp_rps_rounds SET state='cancelled',updated_at=? WHERE id=?",
      )
      .run(timestamp, row.id);
    const refund = store.refundXp(
      row.guild_id,
      row.user_id,
      current.amount_xp * 1000,
      `rps:${row.id}:refund`,
      row.reset_version,
      timestamp,
    );
    const result = {
      type: 'cancelled',
      reason,
      refundXp: refund.delta_milli / 1000,
    };
    store.database
      .prepare('UPDATE xp_rps_rounds SET result_json=? WHERE id=?')
      .run(JSON.stringify(result), row.id);
    store.database
      .prepare(
        "INSERT INTO xp_audit(guild_id,actor_id,action,details_json,created_at) VALUES(?,?,'rps.cancel',?,?)",
      )
      .run(
        row.guild_id,
        row.user_id,
        JSON.stringify({ id: row.id, ...result }),
        timestamp,
      );
    return true;
  });
}

export function cancelMemberRps(store, guildId, userId, timestamp, reason) {
  for (const row of store.database
    .prepare(
      "SELECT * FROM xp_rps_rounds WHERE guild_id=? AND user_id=? AND state IN ('choosing','revealing','draw')",
    )
    .all(guildId, userId))
    cancel(store, row, timestamp, reason);
}

export function cancelGuildRps(store, guildId, timestamp, reason) {
  const rows = store.database
    .prepare(
      "SELECT * FROM xp_rps_rounds WHERE guild_id=? AND state IN ('choosing','revealing','draw')",
    )
    .all(guildId);
  for (const row of rows) cancel(store, row, timestamp, reason);
  return rows.length;
}

export class XpRps {
  constructor(economy) {
    this.e = economy;
    this.db = economy.db;
    this.controllers = new Map();
    this.deliveries = new Map();
    cancelGuildRps(economy.store, economy.guildId, economy.clock(), 'RESTART');
  }

  get(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{22}$/.test(id))
      fail('RPS_NOT_FOUND');
    const row = this.db
      .prepare('SELECT * FROM xp_rps_rounds WHERE id=? AND guild_id=?')
      .get(id, this.e.guildId);
    if (!row) fail('RPS_NOT_FOUND');
    return row;
  }

  view(row) {
    return {
      id: row.id,
      userId: row.user_id,
      channelId: row.channel_id,
      state: row.state,
      testMode: Boolean(row.test_mode),
      amountXp: row.amount_xp,
      stakeXp: row.stake_xp,
      feeXp: row.fee_xp,
      roundIndex: row.round_index,
      drawCount: row.draw_count,
      hand: row.hand,
      opponentHand: row.opponent_hand,
      outcome: row.outcome,
      deadline: row.deadline,
      winMultiplierMilli: JSON.parse(row.snapshot_json).winMultiplierMilli,
      result: row.result_json ? JSON.parse(row.result_json) : null,
    };
  }

  reserve(stake, amount, config) {
    return Math.max(
      amount * 1000,
      roundedGamePayout(stake, config.winMultiplierMilli),
    );
  }

  advance(row) {
    if (!active(row)) return false;
    const member = this.e.store.member(this.e.guildId, row.user_id);
    let reason;
    if (
      !member?.active ||
      member.generation !== row.generation ||
      member.reset_version !== row.reset_version
    )
      reason = 'MEMBER_CHANGED';
    else if (this.e.casino.get(row.user_id)) reason = 'CASINO_BANNED';
    else if (
      !row.test_mode &&
      !this.e.store.settings(this.e.guildId, 'games').value.rps.enabled
    )
      reason = 'DISABLED';
    else if (row.deadline <= this.e.clock()) reason = 'TIMEOUT';
    if (!reason) return true;
    cancel(this.e.store, row, this.e.clock(), reason);
    return false;
  }

  start(actor, input) {
    const requested = this.e.parseAmount(input.amount, 'INVALID_BET');
    if (
      typeof input.channelId !== 'string' ||
      !/^\d{17,20}$/.test(input.channelId)
    )
      fail('GAME_RESTRICTED');
    const settings = this.e.store.settings(this.e.guildId, 'games');
    const config = settings.value.rps;
    const testMode = this.e.gameTestMode(config, actor.userId);
    return this.e.request('rps.start', actor, input, () => {
      this.e.assertGameIdle(actor.userId);
      this.e.pvp.access(actor, config);
      if (
        config.allowedChannelIds.length &&
        !config.allowedChannelIds.includes(input.channelId)
      )
        fail('GAME_RESTRICTED');
      const member = this.e.assertGeneration(actor);
      const amount = this.e.resolveAmount(member, requested, config.maxBetXp);
      if (amount < config.minBetXp || amount > config.maxBetXp)
        fail('INVALID_BET');
      const fee = roundedXpFeeMilli(amount * 1000, RPS_FEE_PERCENT) / 1000;
      const stake = amount - fee;
      const id = randomBytes(11).toString('hex');
      const now = this.e.clock();
      this.db
        .prepare(
          `
        INSERT INTO xp_rps_rounds(id,guild_id,user_id,channel_id,generation,reset_version,
          settings_version,snapshot_json,test_mode,state,amount_xp,stake_xp,fee_xp,
          reserve_milli,deadline,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,'choosing',?,?,?,?,?,?,?)
      `,
        )
        .run(
          id,
          this.e.guildId,
          actor.userId,
          input.channelId,
          member.generation,
          member.reset_version,
          settings.version,
          JSON.stringify(config),
          Number(testMode),
          amount,
          stake,
          fee,
          this.reserve(stake, amount, config),
          now + decisionMs,
          now,
          now,
        );
      this.e.change(
        actor.userId,
        -amount * 1000,
        'game_bet',
        `rps:${id}:bet:1`,
        member,
      );
      this.e.audit(actor.userId, 'rps.start', {
        id,
        amountXp: amount,
        feeXp: fee,
        testMode,
      });
      return { id };
    });
  }

  act(action, actor, input) {
    const initial = this.get(input.id);
    if (actor.userId !== initial.user_id) fail('PVP_OWNER_ONLY');
    if (input.channelId !== initial.channel_id) fail('GAME_RESTRICTED');
    return this.e.request(`rps.${action}`, actor, input, () => {
      const row = this.get(input.id);
      if (
        !Number.isSafeInteger(input.roundIndex) ||
        input.roundIndex !== row.round_index
      )
        fail('PVP_STALE_ROUND');
      if (!active(row)) fail('RPS_CLOSED');
      if (!this.advance(row)) return { id: row.id };
      this.e.pvp.access(actor, JSON.parse(row.snapshot_json));
      if (action === 'choose' && row.state === 'choosing') {
        const result = drawRps(input.choice, this.e.rng);
        this.db
          .prepare(
            "UPDATE xp_rps_rounds SET state='revealing',hand=?,opponent_hand=?,outcome=?,deadline=?,updated_at=? WHERE id=?",
          )
          .run(
            input.choice,
            result.opponentHand,
            result.outcome,
            this.e.clock() + 30000,
            this.e.clock(),
            row.id,
          );
      } else if (action === 'double' && row.state === 'draw') {
        const config = JSON.parse(row.snapshot_json);
        const member = this.e.assertGeneration(actor);
        const maximumXp = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
        const cap = Math.min(
          maximumXp - row.fee_xp,
          Math.floor((maximumXp * 1000) / config.winMultiplierMilli),
        );
        const extra = Math.min(
          row.stake_xp,
          member.xp_milli / 1000,
          cap - row.stake_xp,
        );
        if (!Number.isSafeInteger(extra) || extra < 0) fail('INVALID_BALANCE');
        const amount = row.amount_xp + extra;
        const stake = row.stake_xp + extra;
        this.db
          .prepare(
            `
          UPDATE xp_rps_rounds SET state='choosing',amount_xp=?,stake_xp=?,reserve_milli=?,
            round_index=round_index+1,hand=NULL,opponent_hand=NULL,outcome=NULL,deadline=?,updated_at=?
          WHERE id=?
        `,
          )
          .run(
            amount,
            stake,
            this.reserve(stake, amount, config),
            this.e.clock() + decisionMs,
            this.e.clock(),
            row.id,
          );
        this.e.change(
          actor.userId,
          -extra * 1000,
          'game_bet',
          `rps:${row.id}:bet:${row.round_index + 1}`,
          member,
        );
      } else if (action === 'stop' && row.state === 'draw') {
        this.settle(row, 'draw', row.stake_xp * 1000);
      } else fail('RPS_CLOSED');
      return { id: row.id };
    });
  }

  project(row) {
    if (row.outcome === 'draw')
      return this.view({
        ...row,
        state: 'draw',
        draw_count: row.draw_count + 1,
      });
    const payout =
      row.outcome === 'win'
        ? roundedGamePayout(
            row.stake_xp,
            JSON.parse(row.snapshot_json).winMultiplierMilli,
          )
        : 0;
    return {
      ...this.view(row),
      state: 'completed',
      result: {
        type: row.outcome,
        payoutXp: payout / 1000,
        netXp: payout / 1000 - row.amount_xp,
      },
    };
  }

  finish(id) {
    return this.e.store.transaction(() => {
      const row = this.get(id);
      if (!this.advance(row) || row.state !== 'revealing')
        return this.view(this.get(id));
      if (row.outcome === 'draw') {
        this.db
          .prepare(
            "UPDATE xp_rps_rounds SET state='draw',draw_count=draw_count+1,deadline=?,updated_at=? WHERE id=?",
          )
          .run(this.e.clock() + decisionMs, this.e.clock(), id);
      } else {
        const projected = this.project(row);
        this.settle(row, row.outcome, projected.result.payoutXp * 1000);
      }
      return this.view(this.get(id));
    });
  }

  settle(row, outcome, payout) {
    const result = {
      type: outcome,
      payoutXp: payout / 1000,
      netXp: payout / 1000 - row.amount_xp,
    };
    this.db
      .prepare(
        "UPDATE xp_rps_rounds SET state='completed',result_json=?,updated_at=? WHERE id=?",
      )
      .run(JSON.stringify(result), this.e.clock(), row.id);
    this.e.change(
      row.user_id,
      payout,
      'game_payout',
      `rps:${row.id}:payout`,
      row,
    );
    result.balanceXp = this.e.store.profile(this.e.guildId, row.user_id).xp;
    this.db
      .prepare('UPDATE xp_rps_rounds SET result_json=? WHERE id=?')
      .run(JSON.stringify(result), row.id);
    this.db
      .prepare(
        `
      INSERT INTO xp_game_rounds(guild_id,user_id,game,amount_xp,payout_milli,outcome,choice,
        settings_version,snapshot_json,generation,created_at)
      VALUES(?,?,'rps',?,?,?,?,?,?,?,?)
    `,
      )
      .run(
        this.e.guildId,
        row.user_id,
        row.amount_xp,
        payout,
        outcome,
        row.hand,
        row.settings_version,
        JSON.stringify({
          ...JSON.parse(row.snapshot_json),
          matchId: row.id,
          feeXp: row.fee_xp,
          drawCount: row.draw_count,
          opponentHand: row.opponent_hand,
          testMode: Boolean(row.test_mode),
          result,
        }),
        row.generation,
        this.e.clock(),
      );
    this.e.audit(row.user_id, 'rps.complete', { id: row.id, ...result });
  }

  async execute(action, actor, input, present) {
    if (present !== null && typeof present !== 'function')
      fail('INVALID_TRANSACTION');
    const allowed =
      action === 'start'
        ? ['key', 'amount', 'channelId']
        : ['key', 'id', 'roundIndex', 'channelId', 'choice'];
    if (Object.keys(input).some((key) => !allowed.includes(key)))
      fail('INVALID_TRANSACTION');
    if (!['start', 'choose', 'double', 'stop'].includes(action))
      fail('INVALID_ACTION');
    if (action !== 'start' && this.controllers.has(input.id))
      fail('GAME_IN_PROGRESS');
    const receipt =
      action === 'start'
        ? this.start(actor, input)
        : this.act(action, actor, input);
    const row = this.get(receipt.id);
    if (!present) return this.view(row);
    if (this.controllers.has(row.id)) fail('GAME_IN_PROGRESS');
    const controller = new AbortController();
    this.controllers.set(row.id, controller);
    try {
      await present(this.view(row), controller.signal, () =>
        this.finish(row.id),
      );
      return this.view(this.get(row.id));
    } catch (error) {
      const refunded = cancel(
        this.e.store,
        row,
        this.e.clock(),
        'DELIVERY_FAILED',
      );
      recordXpDiagnostic(
        this.e.store,
        this.e.guildId,
        {
          source: 'rps',
          code: 'RPS_DELIVERY_FAILED',
          level: 'error',
          matchId: row.id,
        },
        error,
      );
      throw new XpError(refunded ? 'RPS_CANCELLED' : 'REPLY_DELIVERY_FAILED', {
        cause: error,
      });
    } finally {
      this.controllers.delete(row.id);
      if (!active(this.get(row.id))) this.deliveries.delete(row.id);
    }
  }

  async tick() {
    const rows = this.db
      .prepare(
        "SELECT * FROM xp_rps_rounds WHERE guild_id=? AND state IN ('choosing','revealing','draw')",
      )
      .all(this.e.guildId);
    for (const row of rows) {
      if (this.e.store.transaction(() => this.advance(row))) continue;
      const deliver = this.deliveries.get(row.id);
      this.deliveries.delete(row.id);
      if (deliver) {
        try {
          await deliver(this.view(this.get(row.id)));
        } catch (error) {
          recordXpDiagnostic(
            this.e.store,
            this.e.guildId,
            {
              source: 'rps',
              code: 'RPS_CANCEL_NOTIFICATION_FAILED',
              level: 'warning',
              matchId: row.id,
            },
            error,
          );
        }
      }
    }
  }

  close() {
    for (const controller of this.controllers.values()) controller.abort();
    if (this.e.store.closed) {
      this.deliveries.clear();
      return;
    }
    cancelGuildRps(this.e.store, this.e.guildId, this.e.clock(), 'SHUTDOWN');
    this.deliveries.clear();
  }
}
