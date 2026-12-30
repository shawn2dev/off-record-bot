import { escapeMarkdown, MessageFlags } from 'discord.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { XP_KO } from './xp-locale-ko.js';
import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';
import { compactXpEmbed } from './xp-embed.js';

const logColors = Object.freeze({
  purchase: 0x24805a,
  raffle: 0x9b59b6,
  gift: 0x3498db,
  xp: 0xf1c40f,
  forum: 0xe67e22,
  quiz: 0x49dccf,
  personalRolePurchase: 0x24805a,
  personalRoleManage: 0x3498db,
});
export const XP_LOG_KINDS = Object.freeze(Object.keys(logColors));
const FORUM_NOTICE_KIND = 'forumNotice';
// Deleted, inaccessible, archived or locked posts can never accept the notice.
const PERMANENT_NOTICE_ERRORS = new Set([10003, 50001, 50013, 50083, 160005]);
const sources = new AsyncLocalStorage();
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const embedLength = (embed) =>
  (embed.title?.length ?? 0) +
  (embed.description?.length ?? 0) +
  (embed.footer?.text?.length ?? 0) +
  (embed.author?.name?.length ?? 0) +
  (embed.fields ?? []).reduce(
    (length, field) => length + field.name.length + field.value.length,
    0,
  );

function messageDetail(message, interaction, guildId) {
  if (
    !snowflake(message?.id) ||
    message.ephemeral === true ||
    message.flags?.has?.(MessageFlags.Ephemeral) ||
    (Number.isSafeInteger(message.flags) &&
      message.flags & MessageFlags.Ephemeral) ||
    (message.guildId && message.guildId !== guildId)
  )
    return null;
  const channelId = message.channelId ?? interaction?.channelId;
  return snowflake(guildId) && snowflake(channelId)
    ? {
        name: XP_KO.logMessageLabel,
        value: `[${XP_KO.logMessageLinkText}](https://discord.com/channels/${guildId}/${channelId}/${message.id})`,
        id: message.id,
      }
    : {
        name: XP_KO.logMessageIdLabel,
        value: `\`${message.id}\``,
        id: message.id,
      };
}

function addMessageDetail(body, detail) {
  const embed = body.embeds[0];
  const candidates = [
    { name: detail.name, value: detail.value },
    { name: XP_KO.logMessageIdLabel, value: `\`${detail.id}\`` },
  ];
  for (const field of candidates) {
    const updated = compactXpEmbed({
      ...embed,
      fields: [...(embed.fields ?? []), field],
    });
    if (embedLength(updated) <= 6000 && (updated.fields?.length ?? 0) <= 25)
      return { ...body, embeds: [updated] };
  }
  throw new XpError('LOG_SOURCE_LIMIT');
}

export async function withXpLogSource(interaction, action) {
  const source = {
    interaction,
    public: false,
    active: true,
    rows: [],
    message: null,
    token: randomUUID(),
  };
  return sources.run(source, async () => {
    try {
      return await action();
    } finally {
      source.active = false;
      for (const { logger, id } of source.rows) {
        try {
          const row = logger.db
            .prepare(
              'SELECT payload_json, attempts FROM xp_log_deliveries WHERE id = ? AND guild_id = ? AND delivered_at IS NULL',
            )
            .get(id, logger.guildId);
          if (!row) continue;
          const payload = JSON.parse(row.payload_json);
          if (payload._source !== source.token) continue;
          delete payload._source;
          const detail = source.public
            ? messageDetail(source.message, interaction, logger.guildId)
            : null;
          const body = detail ? addMessageDetail(payload, detail) : payload;
          logger.db
            .prepare(
              `UPDATE xp_log_deliveries SET payload_json = ?,
            next_attempt_at = CASE WHEN attempts = 0 THEN ? ELSE next_attempt_at END
            WHERE id = ? AND guild_id = ? AND delivered_at IS NULL`,
            )
            .run(JSON.stringify(body), logger.clock(), id, logger.guildId);
        } catch (error) {
          recordXpDiagnostic(
            logger.store,
            logger.guildId,
            {
              source: 'log',
              code: 'LOG_SOURCE_UPDATE_FAILED',
              level: 'error',
              jobId: id,
            },
            error,
          );
        }
      }
    }
  });
}

export function setXpLogSourceVisibility(ephemeral) {
  const source = sources.getStore();
  if (source) source.public = !ephemeral;
}

export function captureXpLogMessage(message) {
  const source = sources.getStore();
  if (source?.active && source.public) source.message = message;
}

const fieldValue = (key, value) => {
  if (['actorId', 'userId', 'winnerId'].includes(key)) return `<@${value}>`;
  if (key === 'roleId') return `<@&${value}>`;
  if (['roleIds', 'rewardRoleIds'].includes(key))
    return value.map((id) => `<@&${id}>`).join(' ');
  if (['forumId', 'dedicatedChannelId'].includes(key)) return `<#${value}>`;
  if (['threshold', 'reactionCount', 'attempts'].includes(key))
    return XP_KO.numberValue(value);
  if (key === 'operation') return XP_KO.logOperations[value];
  if (key === 'personalRoleProduct')
    return XP_KO.logPersonalRoleProducts[value];
  if (key === 'personalRoleAction') return XP_KO.logPersonalRoleActions[value];
  if (['personalRoleState', 'personalRoleIcon'].includes(key))
    return XP_KO.logPersonalRoleStates[value];
  if (key === 'personalRoleFields')
    return value.map((field) => XP_KO.logPersonalRoleFields[field]).join(', ');
  if (key === 'personalRoleColors')
    return value
      .map((color) => `#${color.toString(16).padStart(6, '0').toUpperCase()}`)
      .join(' / ');
  if (key === 'maxRecipients') return XP_KO.numberValue(value);
  if (key === 'forfeited') return XP_KO.logFields.forfeited;
  if (key === 'reason')
    return (
      XP_KO.logReasons[value] ??
      XP_KO.errors[value] ??
      escapeMarkdown(String(value))
    );
  if (key.endsWith('Xp')) return XP_KO.xpValue(value);
  if (key === 'memberCount') return XP_KO.numberValue(value);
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

  enqueue(kind, eventKey, title, details, message = null, mentionRoleIds = []) {
    const channelId = this.store.settings(this.guildId, 'logs').value[kind];
    if (!channelId) return;
    const roles = mentionRoleIds.filter(snowflake);
    let body = {
      ...(roles.length
        ? { content: roles.map((id) => `<@&${id}>`).join(' ') }
        : {}),
      embeds: [
        compactXpEmbed({
          title: XP_KO.logTitles[title],
          color: logColors[kind],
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
        }),
      ],
      allowed_mentions: roles.length
        ? { parse: [], replied_user: false, roles }
        : { parse: [], replied_user: false },
    };
    const source = sources.getStore();
    const direct = messageDetail(message, null, this.guildId);
    if (direct) {
      try {
        body = addMessageDetail(body, direct);
      } catch (error) {
        if (!(error instanceof XpError) || error.code !== 'LOG_SOURCE_LIMIT')
          throw error;
        recordXpDiagnostic(
          this.store,
          this.guildId,
          { source: 'log', code: error.code, level: 'warning', event: kind },
          error,
        );
      }
    }
    const waitForReply =
      !direct &&
      source?.active &&
      source.public &&
      source.interaction.guildId === this.guildId;
    if (waitForReply) body._source = source.token;
    const inserted = this.db
      .prepare(
        `
      INSERT OR IGNORE INTO xp_log_deliveries
        (guild_id, kind, event_key, channel_id, payload_json, created_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        this.guildId,
        kind,
        eventKey,
        channelId,
        JSON.stringify(body),
        this.clock(),
        waitForReply ? this.clock() + 30000 : 0,
      );
    if (waitForReply && inserted.changes)
      source.rows.push({ logger: this, id: Number(inserted.lastInsertRowid) });
  }

  enqueueNotice(eventKey, channelId, body) {
    if (!snowflake(channelId)) return;
    this.enqueueChannel(FORUM_NOTICE_KIND, eventKey, channelId, body);
  }

  enqueueChannel(kind, eventKey, channelId, body) {
    if (
      !snowflake(channelId) ||
      ![...XP_LOG_KINDS, FORUM_NOTICE_KIND].includes(kind)
    )
      throw new XpError('LOG_CHANNEL');
    this.db
      .prepare(
        `INSERT OR IGNORE INTO xp_log_deliveries
          (guild_id, kind, event_key, channel_id, payload_json, created_at, next_attempt_at)
        VALUES (?, ?, ?, ?, ?, ?, 0)`,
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
    return XP_LOG_KINDS.map((kind) => ({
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
    const notice = row.kind === FORUM_NOTICE_KIND;
    try {
      const body = JSON.parse(row.payload_json);
      delete body._source;
      if (notice && !this.discord.forumNotice) throw new XpError('LOG_CHANNEL');
      const message = notice
        ? await this.discord.forumNotice(row.channel_id, body, `xl${row.id}`)
        : await this.discord.logMessage(row.channel_id, body, `xl${row.id}`);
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
          level:
            error instanceof XpError ||
            (notice && PERMANENT_NOTICE_ERRORS.has(error?.code))
              ? 'warning'
              : 'error',
          jobId: row.id,
          event: row.kind,
          attempt: row.attempts,
          channelId: row.channel_id,
        },
        error,
      );
      if (
        notice &&
        (PERMANENT_NOTICE_ERRORS.has(error?.code) ||
          !this.discord.forumNotice ||
          row.attempts >= 9)
      ) {
        this.db
          .prepare(
            `UPDATE xp_log_deliveries SET delivered_at = ?, error_code = ?, attempts = attempts + 1
            WHERE id = ? AND delivered_at IS NULL`,
          )
          .run(this.clock(), String(error?.code ?? code), row.id);
        return;
      }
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
