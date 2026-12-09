import { escapeMarkdown } from 'discord.js';
import { XP_KO } from './xp-locale-ko.js';
import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';

const fieldValue = (key, value) => {
  if (['actorId', 'userId', 'winnerId'].includes(key)) return `<@${value}>`;
  if (key === 'roleId') return `<@&${value}>`;
  if (key === 'operation') return XP_KO.logOperations[value];
  if (key === 'forfeited') return XP_KO.logFields.forfeited;
  if (key === 'reason')
    return (
      XP_KO.logReasons[value] ??
      XP_KO.errors[value] ??
      escapeMarkdown(String(value))
    );
  if (key.endsWith('Xp')) return XP_KO.xpValue(value);
  return escapeMarkdown(String(value));
};

export class XpLogs {
  constructor(
    store,
    { guildId, discord, clock = Date.now, isAvailable = () => true },
  ) {
    this.store = store;
    this.db = store.database;
    this.guildId = guildId;
    this.discord = discord;
    this.clock = clock;
    this.isAvailable = isAvailable;
    this.running = null;
  }

  enqueue(kind, eventKey, title, details) {
    const channelId = this.store.settings(this.guildId, 'logs').value[kind];
    if (!channelId) return;
    const body = {
      embeds: [
        {
          title: XP_KO.logTitles[title],
          color: 0x24805a,
          timestamp: new Date(this.clock()).toISOString(),
          fields: Object.entries(details)
            .filter(
              ([key, value]) =>
                Object.hasOwn(XP_KO.logFields, key) &&
                value !== null &&
                value !== undefined &&
                value !== false,
            )
            .map(([key, value]) => ({
              name: XP_KO.logFields[key],
              value: fieldValue(key, value)
                .slice(0, 1024)
                .replace(/[\uD800-\uDBFF]$/, ''),
            })),
        },
      ],
      allowed_mentions: { parse: [], replied_user: false },
    };
    this.db
      .prepare(
        `
      INSERT OR IGNORE INTO xp_log_deliveries
        (guild_id, kind, event_key, channel_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        this.guildId,
        kind,
        eventKey,
        channelId,
        JSON.stringify(body),
        this.clock(),
      );
  }

  status() {
    return ['purchase', 'raffle', 'gift', 'xp'].map((kind) => ({
      kind,
      ...this.db
        .prepare(
          `
        SELECT COUNT(*) AS pending, COALESCE(SUM(CASE WHEN error_code IS NOT NULL THEN 1 ELSE 0 END), 0) AS failed
        FROM xp_log_deliveries WHERE guild_id = ? AND kind = ? AND delivered_at IS NULL
      `,
        )
        .get(this.guildId, kind),
    }));
  }

  tick() {
    if (this.running) return this.running;
    this.running = this.deliver().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async deliver() {
    if (!this.isAvailable()) return;
    const row = this.db
      .prepare(
        `
      SELECT * FROM xp_log_deliveries WHERE guild_id = ? AND delivered_at IS NULL
        AND next_attempt_at <= ? ORDER BY id LIMIT 1
    `,
      )
      .get(this.guildId, this.clock());
    if (!row) return;
    try {
      const message = await this.discord.logMessage(
        row.channel_id,
        JSON.parse(row.payload_json),
        `xl${row.id}`,
      );
      if (!message || typeof message.id !== 'string')
        throw new XpError('LOG_CHANNEL');
      this.db
        .prepare(
          `
        UPDATE xp_log_deliveries SET delivered_at = ?, message_id = ?, error_code = NULL,
          attempts = attempts + 1 WHERE id = ? AND delivered_at IS NULL
      `,
        )
        .run(this.clock(), message.id, row.id);
    } catch (error) {
      const code =
        error instanceof XpError ? error.code : 'DISCORD_UNAVAILABLE';
      recordXpDiagnostic(
        this.store,
        this.guildId,
        {
          source: 'log',
          code: 'LOG_DELIVERY_FAILED',
          level: error instanceof XpError ? 'warning' : 'error',
          jobId: row.id,
          event: row.kind,
          attempt: row.attempts,
          channelId: row.channel_id,
        },
        error,
      );
      this.db
        .prepare(
          `
        UPDATE xp_log_deliveries SET attempts = attempts + 1, error_code = ?, next_attempt_at = ?
        WHERE id = ? AND delivered_at IS NULL
      `,
        )
        .run(
          code,
          this.clock() +
            Math.min(300000, 5000 * 2 ** Math.min(row.attempts, 6)),
          row.id,
        );
    }
  }
}
