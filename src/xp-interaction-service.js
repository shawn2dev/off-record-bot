import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  ChatInputCommandInteraction,
  ButtonInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import {
  runXpInteraction,
  withoutXpInteraction,
} from './xp-interaction-context.js';
import { XP_INTERACTION_KO } from './xp-interaction-locale-ko.js';

const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const hash = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function summary(value) {
  if (typeof value === 'string') return value.slice(0, 3500);
  return [
    value?.content,
    ...(value?.embeds ?? []).map((embed) => {
      const data = typeof embed.toJSON === 'function' ? embed.toJSON() : embed;
      return [
        data.title,
        data.description,
        ...(data.fields ?? []).map((field) => `${field.name}: ${field.value}`),
      ]
        .filter(Boolean)
        .join('\n');
    }),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 3500);
}

export class XpInteractionService {
  constructor({
    store,
    client,
    guildId,
    applicationId = client.application?.id,
    secret,
    execute,
    isAvailable,
    clock = Date.now,
    makeInteraction,
  }) {
    if (!/^[a-f0-9]{64}$/.test(secret ?? ''))
      throw new Error(
        'XP_INTERACTION_SECRET must be a private 32-byte hex secret.',
      );
    if (!snowflake(applicationId))
      throw new Error(
        'Set a valid Discord application ID before initializing HTTP interactions.',
      );
    Object.assign(this, {
      store,
      client,
      guildId,
      applicationId,
      secret,
      execute,
      isAvailable,
      clock,
      makeInteraction,
    });
    this.active = new Map();
    store.database.exec(`
      UPDATE xp_interaction_requests SET state = 'cancelled', reason = 'restart' WHERE state = 'running';
      UPDATE xp_interaction_requests SET state = 'uncertain', reason = 'restart' WHERE state = 'applied';
    `);
  }

  get database() {
    return this.store.database;
  }

  validate(body) {
    const payload = body?.payload;
    if (
      !payload ||
      !snowflake(payload.id) ||
      payload.application_id !== this.applicationId ||
      !snowflake(payload.guild_id) ||
      !snowflake(payload.member?.user?.id) ||
      ![2, 3].includes(payload.type) ||
      typeof payload.token !== 'string' ||
      payload.token.length < 1 ||
      payload.token.length > 512 ||
      !Number.isSafeInteger(body.deadline) ||
      body.deadline !== body.receivedAt + 30000 ||
      body.receivedAt > this.clock() + 5000 ||
      !Number.isSafeInteger(body.receivedAt) ||
      ![5, 6].includes(body.acknowledgement) ||
      ![0, 64].includes(body.flags)
    ) {
      throw new Error('Invalid internal Discord interaction envelope.');
    }
    if (payload.type === 2 && payload.data?.type !== 1)
      throw new Error('Unsupported Discord command type.');
    if (payload.type === 3 && ![2, 3].includes(payload.data?.component_type))
      throw new Error('Unsupported Discord component type.');
    return {
      id: payload.id,
      owner: payload.member.user.id,
      fingerprint: hash({
        payload,
        deadline: body.deadline,
        receivedAt: body.receivedAt,
        acknowledgement: body.acknowledgement,
        flags: body.flags,
      }),
    };
  }

  record(body) {
    const { id, owner, fingerprint } = this.validate(body);
    return withoutXpInteraction(() =>
      this.store.transaction(() => {
        const previous = this.database
          .prepare('SELECT * FROM xp_interaction_requests WHERE id = ?')
          .get(id);
        if (previous && previous.fingerprint !== fingerprint)
          throw new Error('Conflicting Discord interaction envelope.');
        if (previous) return previous;
        if (body.payload.guild_id !== this.guildId) {
          const error = new Error('Invalid Discord guild.');
          error.code = 'INTERACTION_GUILD';
          throw error;
        }
        this.database
          .prepare(
            `INSERT INTO xp_interaction_requests
        (id, guild_id, user_id, fingerprint, deadline, state, created_at)
        VALUES (?, ?, ?, ?, ?, 'running', ?)`,
          )
          .run(
            id,
            this.guildId,
            owner,
            fingerprint,
            body.deadline,
            this.clock(),
          );
        return this.database
          .prepare('SELECT * FROM xp_interaction_requests WHERE id = ?')
          .get(id);
      }),
    );
  }

  status(id) {
    const row = this.database
      .prepare('SELECT * FROM xp_interaction_requests WHERE id = ?')
      .get(id);
    return {
      state: row.state,
      reason: row.reason,
      summary: row.summary,
      delivered: Boolean(row.delivered),
      active: this.active.has(id),
    };
  }

  cancel(body, reason = 'timeout') {
    this.record(body);
    return withoutXpInteraction(() =>
      this.store.transaction(() => {
        this.database
          .prepare(
            "UPDATE xp_interaction_requests SET state = 'cancelled', reason = ? WHERE id = ? AND state = 'running'",
          )
          .run(reason, body.payload.id);
        return this.status(body.payload.id);
      }),
    );
  }

  interaction(body) {
    if (this.makeInteraction) return this.makeInteraction(body);
    const Constructor =
      body.payload.type === 2
        ? ChatInputCommandInteraction
        : body.payload.data.component_type === 2
          ? ButtonInteraction
          : StringSelectMenuInteraction;
    const interaction = new Constructor(this.client, body.payload);
    interaction.deferred = true;
    interaction.ephemeral =
      body.acknowledgement === 6
        ? Boolean(body.payload.message.flags & 64)
        : Boolean(body.flags & 64);
    return interaction;
  }

  async dispatch(body) {
    const row = this.record(body);
    if (row.state !== 'running' || this.active.has(row.id))
      return this.status(row.id);
    if (!this.isAvailable()) return this.cancel(body, 'unavailable');
    if (this.clock() >= row.deadline) return this.cancel(body);
    const task = this.perform(body);
    this.active.set(row.id, task);
    try {
      return await task;
    } finally {
      this.active.delete(row.id);
    }
  }

  async perform(body) {
    const id = body.payload.id;
    let delivered = false;
    try {
      const interaction = this.interaction(body);
      const edit = interaction.editReply.bind(interaction);
      interaction.editReply = async (value) => {
        let state = this.status(id).state;
        if (state === 'running' && this.clock() >= body.deadline)
          state = this.cancel(body).state;
        const response =
          state === 'cancelled'
            ? {
                content: XP_INTERACTION_KO.cancelled,
                embeds: [],
                components: [],
                attachments: [],
                allowedMentions: { parse: [] },
              }
            : value;
        const final =
          state === 'cancelled' || interaction.xpFinalResponse !== false;
        if (final)
          withoutXpInteraction(() =>
            this.database
              .prepare(
                'UPDATE xp_interaction_requests SET summary = ? WHERE id = ?',
              )
              .run(summary(response), id),
          );
        if (final) delivered = false;
        const message = await edit(response);
        if (final) delivered = true;
        return message;
      };
      await runXpInteraction(
        { database: this.database, id, clock: this.clock },
        () => this.execute(interaction),
      );
      if (this.status(id).state === 'running' && this.clock() >= body.deadline)
        this.cancel(body);
      withoutXpInteraction(() =>
        this.database
          .prepare(
            `UPDATE xp_interaction_requests SET
        state = CASE WHEN state = 'cancelled' THEN state WHEN ? THEN 'completed' WHEN state = 'running' THEN state ELSE 'uncertain' END,
        delivered = ? WHERE id = ?`,
          )
          .run(Number(delivered), Number(delivered), id),
      );
    } catch (error) {
      console.error('Discord HTTP interaction execution failed.', {
        id,
        name: error.name,
        code: error.code,
      });
      if (this.status(id).state === 'running') this.cancel(body, 'execution');
      else
        this.database
          .prepare(
            "UPDATE xp_interaction_requests SET state = 'uncertain' WHERE id = ? AND state = 'applied'",
          )
          .run(id);
    }
    return this.status(id);
  }

  authorized(request) {
    const expected = Buffer.from(`Bearer ${this.secret}`);
    const actual = Buffer.from(request.headers.authorization ?? '');
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  }

  async handleHttp(request, response) {
    const send = (status, value) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify(value));
    };
    if (!this.authorized(request)) {
      request.resume();
      send(403, { error: 'FORBIDDEN' });
      return;
    }
    if (
      request.url === '/internal/interactions/health' &&
      request.method === 'GET'
    ) {
      send(this.isAvailable() ? 200 : 503, {
        ready: this.isAvailable(),
        applicationId: this.applicationId,
        guildId: this.guildId,
      });
      return;
    }
    if (
      request.method !== 'POST' ||
      !/^\/internal\/interactions\/(execute|cancel|status)$/.test(request.url)
    ) {
      request.resume();
      send(404, { error: 'NOT_FOUND' });
      return;
    }
    try {
      if (
        request.headers['content-type'] !== 'application/json' ||
        request.headers['content-encoding']
      )
        throw new Error('Invalid interaction content type.');
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 131072) throw new Error('Interaction envelope too large.');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      this.validate(body);
      const result = request.url.endsWith('/execute')
        ? await this.dispatch(body)
        : request.url.endsWith('/cancel') && this.clock() >= body.deadline
          ? this.cancel(body)
          : (this.record(body), this.status(body.payload.id));
      send(200, result);
    } catch (error) {
      if (error.code === 'INTERACTION_GUILD') {
        send(200, { state: 'rejected', reason: 'guild', delivered: false });
        return;
      }
      console.error('Internal Discord interaction request failed.', {
        name: error.name,
      });
      send(400, { error: 'INVALID_INTERACTION' });
    }
  }
}
