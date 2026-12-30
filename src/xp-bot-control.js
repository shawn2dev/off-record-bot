import { XP_OWNER_ID } from './xp-settings.js';
import { XpError } from './xp-errors.js';
import { cancelGuildPvp } from './xp-pvp.js';
import { cancelGuildRps } from './xp-rps.js';

const fail = (code) => {
  throw new XpError(code);
};

export class XpBotControl {
  constructor(economy) {
    this.e = economy;
    this.changing = false;
  }

  status() {
    return {
      ...this.e.store.botStatus(this.e.guildId),
      changing: this.changing,
    };
  }

  async change(userId, { paused, version }) {
    if (userId !== XP_OWNER_ID) fail('FORBIDDEN');
    if (
      typeof paused !== 'boolean' ||
      !Number.isSafeInteger(version) ||
      version < 0
    )
      fail('INVALID_SETTINGS');
    if (this.changing) fail('BOT_PAUSE_BUSY');
    this.e.assertAvailable();
    const current = this.status();
    if (version !== current.version) fail('SETTINGS_CONFLICT');
    if (paused === current.paused) return current;
    this.changing = true;
    try {
      await Promise.allSettled([...this.e.operations]);
      await this.e.idle();
      const orders = paused
        ? this.e.db
            .prepare(
              "SELECT * FROM xp_orders WHERE guild_id = ? AND state IN ('pending', 'processing', 'review') ORDER BY id",
            )
            .all(this.e.guildId)
        : [];
      const members = new Map();
      for (const id of new Set(orders.map((order) => order.user_id)))
        members.set(id, await this.e.discord.member(id));
      this.e.assertAvailable();
      return this.e.store.transaction(() => {
        if (this.status().version !== version) fail('SETTINGS_CONFLICT');
        const timestamp = this.e.clock();
        const cancelled = { orders: 0, pvp: 0, rps: 0, raffles: 0 };
        if (paused) {
          for (const order of orders) {
            const fresh = this.e.order(order.id);
            if (!['pending', 'processing', 'review'].includes(fresh.state))
              continue;
            const member = members.get(order.user_id);
            if (member?.roleIds.includes(order.role_id)) {
              this.e.assertGeneration(member, fresh);
              this.e.completeOrder(fresh);
            } else {
              this.e.refundOrder(fresh, userId, 'BOT_PAUSED');
              cancelled.orders += 1;
            }
          }
          cancelled.pvp = cancelGuildPvp(
            this.e.store,
            this.e.guildId,
            timestamp,
            'BOT_PAUSED',
          );
          cancelled.rps = cancelGuildRps(
            this.e.store,
            this.e.guildId,
            timestamp,
            'BOT_PAUSED',
          );
          const raffles = this.e.db
            .prepare(
              "SELECT * FROM xp_timed_raffles WHERE guild_id = ? AND state IN ('announcing', 'active')",
            )
            .all(this.e.guildId);
          for (const row of raffles) this.e.raffles.cancel(row, 'BOT_PAUSED');
          cancelled.raffles = raffles.length;
          this.e.store.checkpoint(timestamp);
        }
        // Retain channel tracking, but never carry fractional/elapsed voice XP across a pause.
        this.e.db
          .prepare(
            'UPDATE xp_voice SET updated_at = ?, elapsed_ms = 0, weighted_ms = 0 WHERE guild_id = ? AND user_id != ?',
          )
          .run(timestamp, this.e.guildId, XP_OWNER_ID);
        const next = { paused, changedAt: timestamp };
        this.e.db
          .prepare(
            `INSERT INTO xp_settings (guild_id, section, version, value_json, updated_at, updated_by)
          VALUES (?, 'bot', ?, ?, ?, ?) ON CONFLICT(guild_id, section) DO UPDATE SET
          version = excluded.version, value_json = excluded.value_json,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
          )
          .run(
            this.e.guildId,
            version + 1,
            JSON.stringify(next),
            timestamp,
            userId,
          );
        this.e.audit(userId, paused ? 'bot.pause' : 'bot.resume', {
          version: version + 1,
          ...next,
          cancelled,
        });
        return { version: version + 1, ...next, changing: false, cancelled };
      }, userId);
    } finally {
      this.changing = false;
    }
  }
}
