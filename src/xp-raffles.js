import { randomBytes } from 'node:crypto';
import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { XP_OWNER_ID } from './xp-settings.js';
import { XP_KO } from './xp-locale-ko.js';
import { compactXpEmbed } from './xp-embed.js';
import { roundedXpFeeMilli } from './xp-games.js';

const fail = (code) => {
  throw new XpError(code);
};
const integer = (value, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const terminal = (row) => ['completed', 'cancelled'].includes(row.state);

export function raffleMessage(row) {
  const result = row.result_json ? JSON.parse(row.result_json) : null;
  const active = !terminal(row);
  const labels = XP_KO.raffleLabels;
  const description = active
    ? [
        XP_KO.detailLine([labels.actor, `<@${row.actor_id}>`]),
        XP_KO.detailLine(
          [labels.prize, XP_KO.xpValue(row.payout_xp)],
          [labels.winners, XP_KO.raffleParticipantsValue(1)],
        ),
        row.deduct_xp
          ? XP_KO.detailLine(
              [labels.used, XP_KO.xpValue(row.amount_xp)],
              [labels.fee, XP_KO.xpValue(row.fee_xp)],
            )
          : XP_KO.raffleNoDeduction,
        XP_KO.detailLine(
          [
            labels.role,
            row.role_id ? `<@&${row.role_id}>` : XP_KO.raffleAllRoles,
          ],
          [
            labels.levels,
            `${XP_KO.numberValue(row.min_level ?? 0)} ~ ${row.max_level === null || row.max_level === undefined ? XP_KO.raffleUnlimitedLevel : XP_KO.numberValue(row.max_level)}`,
          ],
        ),
        XP_KO.detailLine([
          labels.ends,
          `<t:${Math.floor(row.ends_at / 1000)}:F> (<t:${Math.floor(row.ends_at / 1000)}:R>)`,
        ]),
      ].join('\n')
    : result.winnerId
      ? XP_KO.detailLine(
          [labels.winner, `<@${result.winnerId}>`],
          [labels.prize, XP_KO.xpValue(row.payout_xp)],
        )
      : `추첨이 취소되었습니다. ${result.reason === 'SERVER_CHANGED' ? '봇의 대상 서버가 변경되었습니다.' : result.reason === 'ANNOUNCEMENT_FAILED' ? '참여 안내를 게시하지 못했습니다.' : '조건에 맞는 참여자가 없습니다.'}\n돌려받은 경험치 ${XP_KO.xpValue(result.refundXp)}${result.forfeited ? '\n초기화 이전 경험치는 복원되지 않습니다.' : ''}`;
  return {
    ...(result?.winnerId
      ? {
          content: XP_KO.raffleWinnerNotification(
            result.winnerId,
            row.payout_xp,
          ),
        }
      : {}),
    embeds: [
      compactXpEmbed({
        title: active
          ? '경험치 추첨'
          : result.winnerId
            ? '경험치 추첨 결과'
            : '경험치 추첨 취소',
        description,
        color: 0x24805a,
        ...(active
          ? {
              footer: {
                text: [
                  XP_KO.raffleEligibilityHelp,
                  XP_KO.raffleParticipationHelp(row.use_button),
                  XP_KO.raffleFinishHelp,
                ].join('\n'),
              },
            }
          : {}),
        fields: row.use_button
          ? [
              {
                name: XP_KO.raffleParticipantsLabel,
                value: XP_KO.raffleParticipantsValue(row.participant_count),
                inline: true,
              },
            ]
          : [],
      }),
    ],
    components: active
      ? [
          {
            type: 1,
            components: [
              ...(row.use_button
                ? [
                    {
                      type: 2,
                      style: 1,
                      label: '참여하기',
                      custom_id: `xe:rjoin:${row.id}`,
                    },
                  ]
                : []),
              {
                type: 2,
                style: 3,
                label: '추첨 실행',
                custom_id: `xe:rdraw:${row.id}`,
              },
            ],
          },
        ]
      : [],
    allowed_mentions: result?.winnerId
      ? { parse: [], users: [result.winnerId] }
      : { parse: [] },
  };
}

export class XpRaffles {
  constructor(economy) {
    this.e = economy;
    this.db = economy.db;
    this.publishing = new Map();
  }

  get(id) {
    const row = this.db
      .prepare(
        `SELECT r.*, (SELECT COUNT(*) FROM xp_raffle_entries WHERE raffle_id = r.id) AS participant_count
         FROM xp_timed_raffles r WHERE r.id = ? AND r.guild_id = ?`,
      )
      .get(id, this.e.guildId);
    if (!row) fail('INVALID_RAFFLE');
    return row;
  }

  admin(actor) {
    return (
      actor.userId === XP_OWNER_ID ||
      actor.roleIds.some((id) =>
        this.e.store
          .settings(this.e.guildId, 'raffle')
          .value.adminRoleIds.includes(id),
      )
    );
  }

  eligible(member, row, entry = null) {
    if (
      member.bot ||
      member.userId === row.actor_id ||
      (row.role_id && !member.roleIds.includes(row.role_id))
    )
      return false;
    const stored = this.e.store.member(this.e.guildId, member.userId);
    if (!stored?.active || stored.joined_at !== member.joinedAt) return false;
    if (
      entry &&
      (stored.generation !== entry.generation ||
        stored.reset_version !== entry.reset_version ||
        member.joinedAt !== entry.joined_at)
    )
      return false;
    const level = this.e.store.progress(this.e.guildId, stored.xp_milli).level;
    return (
      level >= (row.min_level ?? 0) &&
      (row.max_level === null || level <= row.max_level)
    );
  }

  async start(actor, input) {
    const requestedAmount = this.e.parseAmount(input.amount, 'INVALID_RAFFLE');
    const settings = this.e.store.settings(this.e.guildId, 'raffle');
    const minutes = input.minutes ?? 5;
    const deduct = input.deductXp ?? true;
    const useButton = input.useButton ?? true;
    if (
      (requestedAmount !== 'all' &&
        requestedAmount > settings.value.maxAmountXp) ||
      !integer(minutes, 1, settings.value.maxDurationMinutes) ||
      typeof deduct !== 'boolean' ||
      typeof useButton !== 'boolean' ||
      !snowflake(input.channelId) ||
      (input.roleId !== undefined && !snowflake(input.roleId)) ||
      (input.minLevel !== undefined &&
        !integer(input.minLevel, 0, 1000000000)) ||
      (input.maxLevel !== undefined &&
        !integer(input.maxLevel, 0, 1000000000)) ||
      (input.minLevel !== undefined &&
        input.maxLevel !== undefined &&
        input.minLevel > input.maxLevel)
    )
      fail('INVALID_RAFFLE');
    await this.e.discord.raffleChannel(input.channelId);
    if (
      input.roleId &&
      !(await this.e.discord.roles()).some((role) => role.id === input.roleId)
    )
      fail('INVALID_RAFFLE');
    actor = await this.e.trusted(actor.userId);
    const receipt = this.e.request('raffle.start', actor, input, () => {
      if (
        settings.version !==
        this.e.store.settings(this.e.guildId, 'raffle').version
      )
        fail('SETTINGS_CONFLICT');
      if (!deduct && !this.admin(actor)) fail('FORBIDDEN');
      const stored = this.e.assertGeneration(actor);
      const amount = this.e.resolveAmount(
        stored,
        requestedAmount,
        settings.value.maxAmountXp,
      );
      const fee =
        deduct && settings.value.feeEnabled
          ? roundedXpFeeMilli(
              amount * 1000,
              Math.round(settings.value.feePercent * 100) / 100,
            ) / 1000
          : 0;
      if (amount - fee < 1) fail('INVALID_RAFFLE');
      const id = randomBytes(11).toString('hex');
      if (deduct)
        this.e.change(
          actor.userId,
          -amount * 1000,
          'raffle_reserve',
          `raffle:reserve:${id}`,
          stored,
        );
      this.db
        .prepare(
          `INSERT INTO xp_timed_raffles
        (id, guild_id, actor_id, channel_id, state, amount_xp, fee_xp, payout_xp, deduct_xp,
         generation, reset_version, role_id, min_level, max_level, use_button, ends_at, created_at)
        VALUES (?, ?, ?, ?, 'announcing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          this.e.guildId,
          actor.userId,
          input.channelId,
          amount,
          fee,
          amount - fee,
          Number(deduct),
          stored.generation,
          stored.reset_version,
          input.roleId ?? null,
          input.minLevel ?? null,
          input.maxLevel ?? null,
          Number(useButton),
          this.e.clock() + minutes * 60000,
          this.e.clock(),
        );
      this.e.audit(actor.userId, 'raffle.start', {
        id,
        amountXp: amount,
        feeXp: fee,
        deductXp: deduct,
        ...input,
        key: undefined,
      });
      return { id };
    });
    await this.publish(receipt.id);
    return this.get(receipt.id);
  }

  async join(actor, input) {
    const result = this.e.store.transaction(() => {
      this.e.assertAvailable();
      const row = this.get(input.id);
      if (row.state !== 'active' || row.ends_at <= this.e.clock())
        fail('RAFFLE_CLOSED');
      if (!row.use_button || !this.eligible(actor, row))
        fail('RAFFLE_INELIGIBLE');
      const stored = this.e.assertGeneration(actor);
      const { changes } = this.db
        .prepare(
          `INSERT INTO xp_raffle_entries (raffle_id, user_id, generation, reset_version, joined_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(raffle_id, user_id) DO UPDATE SET
        generation = excluded.generation, reset_version = excluded.reset_version, joined_at = excluded.joined_at
        WHERE xp_raffle_entries.generation IS NOT excluded.generation
          OR xp_raffle_entries.reset_version IS NOT excluded.reset_version
          OR xp_raffle_entries.joined_at IS NOT excluded.joined_at`,
        )
        .run(
          row.id,
          actor.userId,
          stored.generation,
          stored.reset_version,
          actor.joinedAt,
        );
      if (changes)
        this.db
          .prepare(
            'UPDATE xp_timed_raffles SET notify_pending = 1, next_attempt_at = 0 WHERE id = ?',
          )
          .run(row.id);
      return { joined: true };
    });
    await this.publish(input.id);
    return result;
  }

  cancel(row, reason) {
    let refundXp = 0,
      forfeited = false;
    if (row.deduct_xp) {
      const refund = this.e.store.refundXp(
        this.e.guildId,
        row.actor_id,
        row.amount_xp * 1000,
        `raffle:refund:${row.id}`,
        row.reset_version,
        this.e.clock(),
      );
      refundXp = refund.delta_milli / 1000;
      forfeited = refund.kind === 'refund_forfeited';
    }
    const result = { reason, refundXp, forfeited };
    this.db
      .prepare(
        "UPDATE xp_timed_raffles SET state = 'cancelled', result_json = ?, notify_pending = 1, next_attempt_at = 0 WHERE id = ?",
      )
      .run(JSON.stringify(result), row.id);
    this.e.audit(row.actor_id, 'raffle.cancel', { id: row.id, ...result });
  }

  async finish(id, actor = null) {
    let row = this.get(id);
    if (actor && actor.userId !== row.actor_id && !this.admin(actor))
      fail('FORBIDDEN');
    if (terminal(row)) return row;
    if (row.state !== 'active') fail('RAFFLE_CLOSED');
    const members = await this.e.discord.members(row.role_id ?? undefined);
    if (actor) actor = await this.e.trusted(actor.userId);
    this.e.store.transaction(() => {
      this.e.assertAvailable();
      row = this.get(id);
      if (terminal(row)) return;
      if (actor && actor.userId !== row.actor_id && !this.admin(actor))
        fail('FORBIDDEN');
      const entries = row.use_button
        ? new Map(
            this.db
              .prepare('SELECT * FROM xp_raffle_entries WHERE raffle_id = ?')
              .all(id)
              .map((entry) => [entry.user_id, entry]),
          )
        : null;
      const candidates = [
        ...new Map(members.map((member) => [member.userId, member])).values(),
      ].filter(
        (member) =>
          (!entries || entries.has(member.userId)) &&
          this.eligible(member, row, entries?.get(member.userId)),
      );
      if (!candidates.length) {
        this.cancel(row, 'NO_CANDIDATES');
        return;
      }
      const offset = this.e.rng(candidates.length);
      if (!integer(offset, 0, candidates.length - 1)) fail('INVALID_RANDOM');
      const winner = candidates[offset];
      const ledger = this.e.change(
        winner.userId,
        row.payout_xp * 1000,
        'raffle',
        `raffle:award:${id}`,
        this.e.assertGeneration(winner),
      );
      const result = {
        winnerId: winner.userId,
        amountXp: row.payout_xp,
        ledgerId: ledger.id,
      };
      this.db
        .prepare(
          "UPDATE xp_timed_raffles SET state = 'completed', result_json = ?, notify_pending = 1, next_attempt_at = 0 WHERE id = ?",
        )
        .run(JSON.stringify(result), id);
      this.e.audit(row.actor_id, 'raffle.finish', { id, ...result });
    }, row.actor_id);
    await this.publish(id);
    return this.get(id);
  }

  async publish(id) {
    if (this.publishing.has(id)) return this.publishing.get(id);
    const pending = this.publishOnce(id).finally(() =>
      this.publishing.delete(id),
    );
    this.publishing.set(id, pending);
    return pending;
  }

  async publishOnce(id) {
    const row = this.get(id);
    if (!row.notify_pending) return;
    try {
      this.e.assertAvailable();
      const message = await this.e.discord.raffleMessage(
        row,
        raffleMessage(row),
      );
      this.e.assertAvailable();
      // Keep later joins and state changes pending when an older message write finishes.
      this.db
        .prepare(
          `UPDATE xp_timed_raffles SET message_id = ?, state = CASE WHEN state = 'announcing' THEN 'active' ELSE state END,
        notify_pending = CASE WHEN state = ?
          AND (SELECT COUNT(*) FROM xp_raffle_entries WHERE raffle_id = ?) = ?
          THEN 0 ELSE 1 END, next_attempt_at = 0, error_code = NULL WHERE id = ?`,
        )
        .run(message.id, row.state, id, row.participant_count, id);
    } catch (error) {
      recordXpDiagnostic(
        this.e.store,
        this.e.guildId,
        {
          source: 'raffle',
          code: 'RAFFLE_NOTIFICATION_FAILED',
          level: error instanceof XpError ? 'warning' : 'error',
          raffleId: id,
          phase: 'notification',
        },
        error,
      );
      this.db
        .prepare(
          "UPDATE xp_timed_raffles SET next_attempt_at = ?, error_code = 'DISCORD_UNAVAILABLE' WHERE id = ?",
        )
        .run(this.e.clock() + 10000, id);
    }
  }

  async tick() {
    const rows = this.db
      .prepare(
        `SELECT id FROM xp_timed_raffles WHERE guild_id = ? AND next_attempt_at <= ?
      AND ((state IN ('announcing', 'active') AND ends_at <= ?) OR notify_pending = 1)
      ORDER BY ends_at, id LIMIT 5`,
      )
      .all(this.e.guildId, this.e.clock(), this.e.clock());
    for (const { id } of rows) {
      try {
        const row = this.get(id);
        if (row.ends_at <= this.e.clock() && row.state === 'active')
          await this.finish(id);
        else {
          if (row.ends_at <= this.e.clock() && row.state === 'announcing')
            this.e.store.transaction(() =>
              this.cancel(this.get(id), 'ANNOUNCEMENT_FAILED'),
            );
          await this.publish(id);
        }
      } catch (error) {
        recordXpDiagnostic(
          this.e.store,
          this.e.guildId,
          {
            source: 'raffle',
            code: 'RAFFLE_PROCESSING_FAILED',
            level: error instanceof XpError ? 'warning' : 'error',
            raffleId: id,
            phase: 'advance',
          },
          error,
        );
        this.db
          .prepare(
            "UPDATE xp_timed_raffles SET next_attempt_at = ?, error_code = 'PROCESSING_FAILED' WHERE id = ?",
          )
          .run(this.e.clock() + 10000, id);
      }
    }
  }
}
