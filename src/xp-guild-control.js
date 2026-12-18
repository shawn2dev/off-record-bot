import { XP_OWNER_ID } from './xp-settings.js';
import { XpError } from './xp-errors.js';
import { raffleMessage } from './xp-raffles.js';
import { XpLogs } from './xp-logs.js';

const fail = (code) => {
  throw new XpError(code);
};
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const ownerOnly = (userId) => {
  if (userId !== XP_OWNER_ID) fail('FORBIDDEN');
};

export function activeXpGuild(store, fallback) {
  const saved = store.database
    .prepare('SELECT guild_id AS guildId, version FROM xp_runtime WHERE id = 1')
    .get();
  return saved ?? { guildId: fallback, version: 0 };
}

export class XpGuildControl {
  constructor({
    store,
    economy,
    admin,
    commands,
    pause,
    resume,
    clock = Date.now,
  }) {
    this.store = store;
    this.economy = economy;
    this.admin = admin;
    this.commands = commands;
    this.pause = pause;
    this.resume = resume;
    this.clock = clock;
    this.changing = false;
    this.running = null;
  }

  current() {
    return activeXpGuild(this.store, this.economy.guildId);
  }

  status(userId) {
    ownerOnly(userId);
    const current = this.current();
    return {
      ...current,
      guildName: this.admin.name(current.guildId),
      pendingRaffles: this.store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_timed_raffles WHERE guild_id = ? AND state IN ('announcing', 'active')",
        )
        .get(current.guildId).n,
    };
  }

  async preview(userId, input) {
    ownerOnly(userId);
    if (!snowflake(input.guildId)) fail('INVALID_GUILD');
    const current = this.current();
    if (input.guildId === current.guildId) fail('GUILD_UNCHANGED');
    const target = await this.admin.inspect(input.guildId);
    return { ...this.status(userId), target };
  }

  async change(userId, input, drain) {
    ownerOnly(userId);
    if (
      !snowflake(input.guildId) ||
      !Number.isSafeInteger(input.version) ||
      input.version < 0
    )
      fail('INVALID_GUILD');
    if (this.changing) fail('GUILD_SWITCH_BUSY');
    this.changing = true;
    let paused = false;
    let committed = false;
    let prepared = false;
    try {
      const current = this.current();
      if (current.version !== input.version) fail('GUILD_SWITCH_STALE');
      if (input.guildId === current.guildId) fail('GUILD_UNCHANGED');
      await this.running;
      const target = await this.admin.inspect(input.guildId);
      // Prepare destination commands before pausing or committing the source.
      prepared = true;
      this.store.database
        .prepare('INSERT OR IGNORE INTO xp_guild_cleanup (guild_id) VALUES (?)')
        .run(input.guildId);
      await this.admin.commands(input.guildId, this.commands(input.guildId));
      paused = true;
      await this.pause(drain);
      const result = this.store.transaction(() => {
        if (this.current().version !== input.version)
          fail('GUILD_SWITCH_STALE');
        const rows = this.store.database
          .prepare(
            "SELECT * FROM xp_timed_raffles WHERE guild_id = ? AND state IN ('announcing', 'active')",
          )
          .all(current.guildId);
        for (const row of rows)
          this.economy.raffles.cancel(row, 'SERVER_CHANGED');
        this.store.database
          .prepare(
            `INSERT INTO xp_runtime (id, guild_id, version, updated_at, updated_by)
          VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
          guild_id = excluded.guild_id, version = excluded.version,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
          )
          .run(input.guildId, input.version + 1, this.clock(), userId);
        this.store.database
          .prepare('DELETE FROM xp_guild_cleanup WHERE guild_id = ?')
          .run(input.guildId);
        this.store.database
          .prepare(
            `INSERT INTO xp_guild_cleanup (guild_id) VALUES (?)
          ON CONFLICT(guild_id) DO UPDATE SET next_attempt_at = 0, error_code = NULL`,
          )
          .run(current.guildId);
        for (const table of [
          'xp_auth_refresh',
          'xp_auth_tokens',
          'xp_auth_codes',
          'xp_auth_states',
          'xp_auth_sessions',
        ])
          this.store.database.prepare(`DELETE FROM ${table}`).run();
        const result = {
          guildId: input.guildId,
          guildName: target.guildName,
          previousGuildId: current.guildId,
          version: input.version + 1,
          cancelledRaffles: rows.length,
          loginRequired: true,
        };
        this.economy.audit(userId, 'guild.change', result);
        return result;
      });
      committed = true;
      return result;
    } finally {
      if (!committed) {
        if (prepared)
          this.store.database
            .prepare(
              'INSERT OR IGNORE INTO xp_guild_cleanup (guild_id) VALUES (?)',
            )
            .run(input.guildId);
        if (paused) this.resume();
        this.changing = false;
      }
    }
  }

  tick() {
    if (this.changing) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.cleanup().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async cleanup() {
    const row = this.store.database
      .prepare(
        'SELECT guild_id FROM xp_guild_cleanup WHERE next_attempt_at <= ? ORDER BY next_attempt_at, guild_id LIMIT 1',
      )
      .get(this.clock());
    if (!row) return;
    const guildId = row.guild_id;
    if (guildId === this.current().guildId) {
      this.store.database
        .prepare('DELETE FROM xp_guild_cleanup WHERE guild_id = ?')
        .run(guildId);
      return;
    }
    try {
      await this.admin.commands(guildId, []);
      const pending = this.store.database
        .prepare(
          `SELECT r.*, (SELECT COUNT(*) FROM xp_raffle_entries WHERE raffle_id = r.id) AS participant_count
        FROM xp_timed_raffles r WHERE r.guild_id = ? AND r.state = 'cancelled'
        AND r.notify_pending = 1 ORDER BY r.id LIMIT 5`,
        )
        .all(guildId);
      for (const raffle of pending) {
        const message = await this.admin.notify(
          guildId,
          raffle,
          raffleMessage(raffle),
        );
        this.store.database
          .prepare(
            'UPDATE xp_timed_raffles SET message_id = ?, notify_pending = 0, error_code = NULL WHERE id = ?',
          )
          .run(message.id, raffle.id);
      }
      const left = this.store.database
        .prepare(
          "SELECT 1 FROM xp_timed_raffles WHERE guild_id = ? AND state = 'cancelled' AND notify_pending = 1 LIMIT 1",
        )
        .get(guildId);
      const logs = new XpLogs(this.store, {
        guildId,
        clock: this.clock,
        discord: {
          logMessage: (...args) => this.admin.logMessage(guildId, ...args),
        },
      });
      await logs.tick();
      const logPending = logs.status().some((item) => item.pending > 0);
      if (!left && !logPending)
        this.store.database
          .prepare('DELETE FROM xp_guild_cleanup WHERE guild_id = ?')
          .run(guildId);
    } catch (error) {
      const code =
        error instanceof XpError ? error.code : 'DISCORD_UNAVAILABLE';
      console.error('XP previous guild cleanup failed.', code);
      this.store.database
        .prepare(
          'UPDATE xp_guild_cleanup SET next_attempt_at = ?, error_code = ? WHERE guild_id = ?',
        )
        .run(this.clock() + 30000, code, guildId);
    }
  }
}
