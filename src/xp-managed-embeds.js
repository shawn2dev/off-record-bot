import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { XpError } from './xp-errors.js';
import { recordXpDiagnostic } from './xp-audit.js';

const object = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = (value) =>
  typeof value === 'string' &&
  /^[1-9]\d{0,15}$/.test(value) &&
  Number.isSafeInteger(Number(value));
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
function keys(value, allowed) {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new XpError('INVALID_EMBED');
}
function string(value, max, required = false) {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    (required && !value.trim())
  )
    throw new XpError('INVALID_EMBED');
  return value;
}
export function validEmbedUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !value.trim())
    return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    ['https:', 'http:'].includes(parsed.protocol) &&
    !parsed.username &&
    !parsed.password
  );
}
function url(value) {
  if (!validEmbedUrl(value)) throw new XpError('INVALID_EMBED');
  return value;
}
export function validateManagedEmbed(document) {
  keys(document, ['content', 'embed', 'timestamp']);
  const content = string(document.content, 2000);
  if (typeof document.timestamp !== 'boolean')
    throw new XpError('INVALID_EMBED');
  const input = document.embed;
  keys(input, [
    'title',
    'description',
    'url',
    'color',
    'author',
    'footer',
    'image',
    'thumbnail',
    'fields',
  ]);
  const embed = {};
  let length = 0;
  for (const [key, max] of [
    ['title', 256],
    ['description', 4096],
  ]) {
    if (input[key] !== undefined) {
      embed[key] = string(input[key], max, true);
      length += embed[key].length;
    }
  }
  if (input.url !== undefined) {
    if (!input.title) throw new XpError('INVALID_EMBED');
    embed.url = url(input.url);
  }
  if (input.color !== undefined) {
    if (
      !Number.isInteger(input.color) ||
      input.color < 0 ||
      input.color > 0xffffff
    )
      throw new XpError('INVALID_EMBED');
    embed.color = input.color;
  }
  for (const [key, label, max] of [
    ['author', 'name', 256],
    ['footer', 'text', 2048],
  ]) {
    if (input[key] === undefined) continue;
    keys(input[key], [label, 'icon_url', ...(key === 'author' ? ['url'] : [])]);
    embed[key] = { [label]: string(input[key][label], max, true) };
    length += embed[key][label].length;
    for (const field of ['icon_url', ...(key === 'author' ? ['url'] : [])])
      if (input[key][field] !== undefined)
        embed[key][field] = url(input[key][field]);
  }
  for (const key of ['image', 'thumbnail']) {
    if (input[key] === undefined) continue;
    keys(input[key], ['url']);
    embed[key] = { url: url(input[key].url) };
  }
  if (input.fields !== undefined) {
    if (!Array.isArray(input.fields) || input.fields.length > 25)
      throw new XpError('INVALID_EMBED');
    embed.fields = input.fields.map((field) => {
      keys(field, ['name', 'value', 'inline']);
      if (typeof field.inline !== 'boolean') throw new XpError('INVALID_EMBED');
      const name = string(field.name, 256, true);
      const value = string(field.value, 1024, true);
      length += name.length + value.length;
      return { name, value, inline: field.inline };
    });
  }
  if (length > 6000 || (!length && !embed.image && !embed.thumbnail))
    throw new XpError('INVALID_EMBED');
  return { content, embed, timestamp: document.timestamp };
}
const named = (value) => string(value, 80, true).trim().normalize('NFC');

function validateEmojiUpload(input) {
  if (
    !object(input) ||
    Object.keys(input).some((key) => !['key', 'name', 'image'].includes(key))
  )
    throw new XpError('INVALID_EMOJI_UPLOAD');
  if (
    typeof input.name !== 'string' ||
    !/^[A-Za-z0-9_]{2,32}$/.test(input.name)
  )
    throw new XpError('INVALID_EMOJI_UPLOAD');
  if (typeof input.image !== 'string' || input.image.length > 349560)
    throw new XpError('INVALID_EMOJI_UPLOAD');
  const match =
    /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(
      input.image,
    );
  if (!match) throw new XpError('INVALID_EMOJI_UPLOAD');
  const bytes = Buffer.from(match[2], 'base64');
  const signatures = {
    png: bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
    jpeg: bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255,
    gif: ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')),
    webp:
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP',
  };
  if (
    !bytes.length ||
    bytes.length > 262144 ||
    bytes.toString('base64') !== match[2] ||
    !signatures[match[1]]
  )
    throw new XpError('INVALID_EMOJI_UPLOAD');
}

export function normalizeManagedEmbed(document, emojis) {
  const byId = new Map(emojis.map((emoji) => [emoji.id, emoji]));
  const byName = new Map();
  emojis.forEach((emoji) => {
    const matches = byName.get(emoji.name) || [];
    matches.push(emoji);
    byName.set(emoji.name, matches);
  });
  const normalize = (value) =>
    value.replace(
      /(?<!\\)(?:```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)|\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>]+|<(a?):([\p{L}\p{N}_]+):(\d{17,20})>|:([\p{L}\p{N}_]{2,32}):)/gu,
      (match, animated, name, id, alias) => {
        if (!id && !alias) return match;
        const matches = alias ? byName.get(alias) : null;
        if (matches?.length > 1) throw new XpError('INVALID_EMBED');
        const emoji = id ? byId.get(id) : matches?.[0];
        return emoji
          ? `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`
          : match;
      },
    );
  const embed = { ...document.embed };
  for (const key of ['title', 'description'])
    if (embed[key] !== undefined) embed[key] = normalize(embed[key]);
  for (const [key, label] of [
    ['author', 'name'],
    ['footer', 'text'],
  ])
    if (embed[key])
      embed[key] = { ...embed[key], [label]: normalize(embed[key][label]) };
  if (embed.fields)
    embed.fields = embed.fields.map((field) => ({
      ...field,
      name: normalize(field.name),
      value: normalize(field.value),
    }));
  return validateManagedEmbed({
    ...document,
    content: normalize(document.content),
    embed,
  });
}

export class XpManagedEmbeds {
  constructor({ store, discord, clock = Date.now }) {
    Object.assign(this, { store, discord, clock });
    this.running = null;
    this.closed = false;
  }
  get db() {
    return this.store.database;
  }
  get(guildId, kind, id) {
    if (!identifier(id)) throw new XpError('EMBED_NOT_FOUND');
    const row = this.db
      .prepare(`SELECT * FROM xp_embed_${kind} WHERE guild_id=? AND id=?`)
      .get(guildId, id);
    if (!row) throw new XpError('EMBED_NOT_FOUND');
    return row;
  }
  template(row) {
    return {
      id: String(row.id),
      name: row.name,
      version: row.version,
      document: JSON.parse(row.document_json),
      updatedAt: row.updated_at,
    };
  }
  list(guildId, kind, after) {
    if (after !== null && !identifier(after))
      throw new XpError('INVALID_EMBED');
    const rows = this.db
      .prepare(
        `SELECT * FROM xp_embed_${kind} WHERE guild_id=? ${after === null ? '' : 'AND id<?'} ORDER BY id DESC LIMIT 51`,
      )
      .all(guildId, ...(after === null ? [] : [after]));
    const items = rows.slice(0, 50).map((row) =>
      kind === 'templates'
        ? {
            id: String(row.id),
            name: row.name,
            version: row.version,
            updatedAt: row.updated_at,
          }
        : {
            id: String(row.id),
            name: row.name,
            version: row.version,
            templateId: String(row.template_id),
            channelId: row.channel_id,
            messageId: row.message_id,
            state: row.state,
            deleting: row.deleting === 1,
            error: row.error_code,
            syncedVersion: row.synced_version,
          },
    );
    return { items, nextCursor: rows.length > 50 ? items.at(-1).id : null };
  }
  requestReceipt(guildId, actorId, action, input) {
    if (
      typeof input.key !== 'string' ||
      !/^[A-Za-z0-9:_-]{1,120}$/.test(input.key)
    )
      throw new XpError('INVALID_EMBED');
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([action, input]))
      .digest('hex');
    const receipt = this.db
      .prepare(
        'SELECT * FROM xp_embed_requests WHERE guild_id=? AND actor_id=? AND request_key=?',
      )
      .get(guildId, actorId, input.key);
    if (receipt && receipt.fingerprint !== fingerprint)
      throw new XpError('EMBED_CONFLICT');
    return {
      fingerprint,
      result: receipt ? JSON.parse(receipt.result_json) : null,
    };
  }
  change(guildId, actorId, action, input, perform) {
    return this.store.transaction(() => {
      const receipt = this.requestReceipt(guildId, actorId, action, input);
      if (receipt.result) return receipt.result;
      const result = perform();
      this.db
        .prepare('INSERT INTO xp_embed_requests VALUES (?,?,?,?,?,?)')
        .run(
          guildId,
          actorId,
          input.key,
          receipt.fingerprint,
          JSON.stringify(result),
          this.clock(),
        );
      this.db
        .prepare(
          'INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
        )
        .run(
          guildId,
          actorId,
          `embed.${action}`,
          JSON.stringify(result),
          this.clock(),
        );
      return result;
    }, actorId);
  }
  checkName(guildId, kind, name, id = '0') {
    if (
      this.db
        .prepare(
          `SELECT 1 FROM xp_embed_${kind} WHERE guild_id=? AND name=? COLLATE NOCASE AND id<>?`,
        )
        .get(guildId, name, id)
    )
      throw new XpError('EMBED_NAME_CONFLICT');
  }
  checkVersion(row, version) {
    if (!Number.isSafeInteger(version) || row.version !== version)
      throw new XpError('EMBED_CONFLICT');
  }
  async resolveDocument(document) {
    if (
      !/<a?:[\p{L}\p{N}_]+:\d{17,20}>|:[\p{L}\p{N}_]{2,32}:/u.test(
        JSON.stringify(document),
      )
    )
      return validateManagedEmbed(document);
    return normalizeManagedEmbed(
      document,
      await this.discord.emojis({ cached: true }),
    );
  }
  async uploadEmoji(guildId, actorId, input) {
    validateEmojiUpload(input);
    const receipt = this.requestReceipt(
      guildId,
      actorId,
      'emoji-upload',
      input,
    );
    if (receipt.result) {
      if (receipt.result.pending) throw new XpError('EMOJI_UPLOAD_UNCERTAIN');
      return receipt.result;
    }
    if (this.emojiUpload) throw new XpError('EMOJI_UPLOAD_PENDING');
    this.emojiUpload = true;
    try {
      const emojis = await this.discord.emojis({ cached: true });
      if (
        emojis.some(
          (emoji) =>
            emoji.source === 'application' &&
            emoji.name.toLowerCase() === input.name.toLowerCase(),
        )
      )
        throw new XpError('EMOJI_NAME_CONFLICT');
      this.db
        .prepare('INSERT INTO xp_embed_requests VALUES (?,?,?,?,?,?)')
        .run(
          guildId,
          actorId,
          input.key,
          receipt.fingerprint,
          JSON.stringify({ pending: true }),
          this.clock(),
        );
      let emoji;
      try {
        emoji = await this.discord.createApplicationEmoji(
          input.name,
          input.image,
        );
      } catch (error) {
        const rejected = [400, 401, 403, 404, 413, 429].includes(error.status);
        const code = rejected
          ? 'EMOJI_UPLOAD_REJECTED'
          : 'EMOJI_UPLOAD_UNCERTAIN';
        if (rejected)
          this.db
            .prepare(
              'DELETE FROM xp_embed_requests WHERE guild_id=? AND actor_id=? AND request_key=?',
            )
            .run(guildId, actorId, input.key);
        recordXpDiagnostic(
          this.store,
          guildId,
          {
            actorId,
            source: 'api',
            component: 'embed',
            componentAction: 'emoji-upload',
            level: 'warning',
            code,
          },
          error,
        );
        throw new XpError(code, { cause: error });
      }
      this.store.transaction(() => {
        this.db
          .prepare(
            'UPDATE xp_embed_requests SET result_json=? WHERE guild_id=? AND actor_id=? AND request_key=?',
          )
          .run(JSON.stringify(emoji), guildId, actorId, input.key);
        this.db
          .prepare(
            'INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
          )
          .run(
            guildId,
            actorId,
            'embed.emoji-upload',
            JSON.stringify(emoji),
            this.clock(),
          );
      }, actorId);
      return emoji;
    } finally {
      this.emojiUpload = false;
    }
  }
  async route(guildId, actorId, method, requestUrl, body) {
    if (requestUrl.pathname === '/api/embeds/emojis' && method === 'POST') {
      if (requestUrl.search) throw new XpError('INVALID_EMOJI_UPLOAD');
      return this.uploadEmoji(guildId, actorId, body);
    }
    const match =
      /^\/api\/embeds\/(templates|posts)(?:\/([1-9]\d{0,15}))?(\/retry)?$/.exec(
        requestUrl.pathname,
      );
    if (method === 'GET' && requestUrl.pathname === '/api/embeds/channels') {
      if ([...requestUrl.searchParams].length)
        throw new XpError('INVALID_EMBED');
      return { items: await this.discord.channels({ cached: true }) };
    }
    if (method === 'GET' && requestUrl.pathname === '/api/embeds/metadata') {
      if (requestUrl.search) throw new XpError('INVALID_EMBED');
      const [roles, emojis] = await Promise.all([
        this.discord.roles({ cached: true }),
        this.discord.emojis({ cached: true }),
      ]);
      return {
        roles: roles.map(({ id, name, color }) => ({ id, name, color })),
        emojis,
      };
    }
    if (!match) throw new XpError('EMBED_NOT_FOUND');
    const [, kind, id, retry] = match;
    if (method === 'GET' && !retry) {
      if (
        [...requestUrl.searchParams.keys()].some((key) => key !== 'after') ||
        requestUrl.searchParams.getAll('after').length > 1 ||
        (id && requestUrl.search)
      )
        throw new XpError('INVALID_EMBED');
      if (id) {
        const row = this.get(guildId, kind, id);
        if (kind !== 'templates') throw new XpError('EMBED_NOT_FOUND');
        return this.template(row);
      }
      return this.list(guildId, kind, requestUrl.searchParams.get('after'));
    }
    if (requestUrl.search) throw new XpError('INVALID_EMBED');
    if (
      kind === 'templates' &&
      !retry &&
      ['POST', 'PUT', 'DELETE'].includes(method)
    ) {
      keys(
        body,
        method === 'DELETE'
          ? ['key', 'version']
          : ['key', 'version', 'name', 'document'],
      );
      if ((method === 'POST' && id) || (method !== 'POST' && !id))
        throw new XpError('INVALID_EMBED');
      const action = `${method}.template.${id ?? ''}`;
      const receipt = this.requestReceipt(guildId, actorId, action, body);
      if (receipt.result) return receipt.result;
      const document =
        method === 'DELETE' ? null : validateManagedEmbed(body.document);
      if (document) await this.resolveDocument(document);
      return this.change(guildId, actorId, action, body, () => {
        const old = id ? this.get(guildId, kind, id) : null;
        if (old) this.checkVersion(old, body.version);
        if (method === 'DELETE') {
          if (
            this.db
              .prepare(
                'SELECT 1 FROM xp_embed_posts WHERE guild_id=? AND template_id=? LIMIT 1',
              )
              .get(guildId, id)
          )
            throw new XpError('EMBED_IN_USE');
          this.db
            .prepare('DELETE FROM xp_embed_templates WHERE guild_id=? AND id=?')
            .run(guildId, id);
          return { id, deleted: true };
        }
        const name = named(body.name);
        this.checkName(guildId, kind, name, id);
        const timestamp = this.clock();
        if (!old) {
          const created = this.db
            .prepare(
              'INSERT INTO xp_embed_templates (guild_id,name,document_json,version,updated_at) VALUES (?,?,?,1,?)',
            )
            .run(guildId, name, JSON.stringify(document), timestamp);
          return { id: String(created.lastInsertRowid), version: 1 };
        }
        this.db
          .prepare(
            'UPDATE xp_embed_templates SET name=?,document_json=?,version=version+1,updated_at=? WHERE guild_id=? AND id=?',
          )
          .run(name, JSON.stringify(document), timestamp, guildId, id);
        this.db
          .prepare(
            "UPDATE xp_embed_posts SET version=version+1,state=CASE WHEN message_id IS NULL AND state='failed' THEN 'failed' ELSE 'pending' END,attempts=0,next_attempt_at=?,error_code=CASE WHEN message_id IS NULL AND state='failed' THEN error_code ELSE NULL END WHERE guild_id=? AND template_id=? AND deleting=0",
          )
          .run(timestamp, guildId, id);
        return { id, version: old.version + 1 };
      });
    }
    if (kind === 'posts' && ['POST', 'PUT', 'DELETE'].includes(method)) {
      keys(
        body,
        method === 'DELETE' || retry
          ? ['key', 'version']
          : [
              'key',
              'version',
              'name',
              'templateId',
              ...(method === 'POST' ? ['channelId'] : []),
            ],
      );
      if (
        (method === 'POST' && id && !retry) ||
        (method !== 'POST' && !id) ||
        (retry && method !== 'POST')
      )
        throw new XpError('INVALID_EMBED');
      return this.change(
        guildId,
        actorId,
        `${method}.post.${id ?? ''}${retry ?? ''}`,
        body,
        () => {
          const old = id ? this.get(guildId, kind, id) : null;
          if (old) this.checkVersion(old, body.version);
          if (method === 'DELETE' || retry) {
            if (retry && old.state !== 'failed')
              throw new XpError('EMBED_CONFLICT');
            if (
              method === 'DELETE' &&
              old.sending_at !== null &&
              old.message_id === null
            )
              throw new XpError('EMBED_UNCERTAIN');
            this.db
              .prepare(
                "UPDATE xp_embed_posts SET version=version+1,state='pending',deleting=?,attempts=0,next_attempt_at=?,error_code=NULL,sending_at=NULL WHERE guild_id=? AND id=?",
              )
              .run(
                method === 'DELETE' ? 1 : old.deleting,
                this.clock(),
                guildId,
                id,
              );
            return { id, version: old.version + 1 };
          }
          const template = this.get(guildId, 'templates', body.templateId);
          const name = named(body.name);
          this.checkName(guildId, kind, name, id);
          if (!old) {
            if (!snowflake(body.channelId)) throw new XpError('INVALID_EMBED');
            const nonce = createHash('sha256')
              .update(`${guildId}:${actorId}:${body.key}`)
              .digest('hex')
              .slice(0, 24);
            const created = this.db
              .prepare(
                "INSERT INTO xp_embed_posts (guild_id,name,template_id,channel_id,nonce,version,state,next_attempt_at) VALUES (?,?,?,?,?,1,'pending',?)",
              )
              .run(
                guildId,
                name,
                template.id,
                body.channelId,
                nonce,
                this.clock(),
              );
            return { id: String(created.lastInsertRowid), version: 1 };
          }
          if (old.deleting) throw new XpError('EMBED_CONFLICT');
          this.db
            .prepare(
              "UPDATE xp_embed_posts SET name=?,template_id=?,version=version+1,state=CASE WHEN message_id IS NULL AND state='failed' THEN 'failed' ELSE 'pending' END,attempts=0,next_attempt_at=?,error_code=CASE WHEN message_id IS NULL AND state='failed' THEN error_code ELSE NULL END WHERE guild_id=? AND id=?",
            )
            .run(name, template.id, this.clock(), guildId, id);
          return { id, version: old.version + 1 };
        },
      );
    }
    throw new XpError('INVALID_EMBED');
  }
  start(getGuildId, available) {
    this.db
      .prepare(
        "UPDATE xp_embed_posts SET state=CASE WHEN message_id IS NULL THEN 'failed' ELSE 'pending' END,error_code=CASE WHEN message_id IS NULL THEN 'EMBED_UNCERTAIN' ELSE NULL END WHERE state='working' OR (message_id IS NULL AND sending_at IS NOT NULL)",
      )
      .run();
    const tick = async () => {
      if (this.closed) return;
      try {
        if (available()) await this.drain(getGuildId());
      } catch (error) {
        recordXpDiagnostic(
          this.store,
          getGuildId(),
          { source: 'api', code: 'EMBED_WORKER_FAILED', level: 'error' },
          error,
        );
      } finally {
        if (!this.closed) {
          this.timer = setTimeout(tick, 2000);
          this.timer.unref();
        }
      }
    };
    this.timer = setTimeout(tick, 0);
  }
  async drain(guildId) {
    if (this.running || this.closed) return;
    this.running = this.deliver(guildId);
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }
  async deliver(guildId) {
    const row = this.db
      .prepare(
        "SELECT p.*,t.document_json,t.version AS template_version FROM xp_embed_posts p JOIN xp_embed_templates t ON t.id=p.template_id AND t.guild_id=p.guild_id WHERE p.guild_id=? AND p.state='pending' AND (p.message_id IS NOT NULL OR p.sending_at IS NULL) AND p.next_attempt_at<=? ORDER BY p.next_attempt_at,p.id LIMIT 1",
      )
      .get(guildId, this.clock());
    if (!row) return;
    this.db
      .prepare(
        "UPDATE xp_embed_posts SET state='working',sending_at=CASE WHEN message_id IS NULL AND deleting=0 THEN ? ELSE sending_at END WHERE guild_id=? AND id=? AND version=?",
      )
      .run(this.clock(), guildId, row.id, row.version);
    let sent = false;
    try {
      if (row.deleting) {
        if (row.message_id)
          await this.discord.managedEmbedMessage(
            'delete',
            row.channel_id,
            row.message_id,
          );
        this.db
          .prepare(
            'DELETE FROM xp_embed_posts WHERE guild_id=? AND id=? AND version=?',
          )
          .run(guildId, row.id, row.version);
        return;
      }
      const document = await this.resolveDocument(
        JSON.parse(row.document_json),
      );
      const payload = {
        content: document.content,
        embeds: [
          {
            ...document.embed,
            ...(document.timestamp
              ? { timestamp: new Date(this.clock()).toISOString() }
              : {}),
          },
        ],
        allowed_mentions: { parse: [], replied_user: false },
      };
      sent = true;
      const message = await this.discord.managedEmbedMessage(
        row.message_id ? 'edit' : 'create',
        row.channel_id,
        row.message_id,
        payload,
        row.nonce,
      );
      if (!row.message_id) {
        if (!snowflake(message?.id)) throw new XpError('EMBED_UNCERTAIN');
        this.db
          .prepare(
            'UPDATE xp_embed_posts SET message_id=? WHERE guild_id=? AND id=? AND message_id IS NULL',
          )
          .run(message.id, guildId, row.id);
      }
      this.db
        .prepare(
          "UPDATE xp_embed_posts SET state='synced',synced_version=?,attempts=0,error_code=NULL WHERE guild_id=? AND id=? AND version=?",
        )
        .run(row.template_version, guildId, row.id, row.version);
    } catch (error) {
      const attempts = row.attempts + 1;
      if (!sent && !row.deleting) {
        this.db
          .prepare(
            'UPDATE xp_embed_posts SET sending_at=NULL WHERE guild_id=? AND id=? AND message_id IS NULL',
          )
          .run(guildId, row.id);
      }
      if (!row.message_id && !row.deleting && sent) {
        this.db
          .prepare(
            "UPDATE xp_embed_posts SET state='failed',attempts=?,error_code='EMBED_UNCERTAIN' WHERE guild_id=? AND id=? AND message_id IS NULL",
          )
          .run(attempts, guildId, row.id);
      }
      const retry =
        Boolean(row.message_id) &&
        attempts < 5 &&
        ![10003, 10008, 50001, 50013].includes(error.code);
      this.db
        .prepare(
          'UPDATE xp_embed_posts SET state=?,attempts=?,next_attempt_at=?,error_code=? WHERE guild_id=? AND id=? AND version=?',
        )
        .run(
          retry ? 'pending' : 'failed',
          attempts,
          this.clock() + Math.min(300000, 5000 * 2 ** attempts),
          row.message_id
            ? 'EMBED_DELIVERY_FAILED'
            : sent
              ? 'EMBED_UNCERTAIN'
              : error.code === 'INVALID_EMBED'
                ? 'INVALID_EMBED'
                : 'EMBED_METADATA_FAILED',
          guildId,
          row.id,
          row.version,
        );
      recordXpDiagnostic(
        this.store,
        guildId,
        {
          source: 'api',
          code: 'EMBED_DELIVERY_FAILED',
          level: 'error',
          jobId: row.id,
        },
        error,
      );
    }
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
