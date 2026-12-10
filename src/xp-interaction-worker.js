import { XP_INTERACTION_KO as text } from './xp-interaction-locale-ko.js';

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);
const hex = (bytes) =>
  [...new Uint8Array(bytes)]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
const digest = (value) =>
  crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)).then(hex);
const bytes = (value) =>
  Uint8Array.from(value.match(/../g), (pair) => parseInt(pair, 16));
const stub = (env, name) =>
  env.INTERACTIONS.get(env.INTERACTIONS.idFromName(name));
const auth = (request, env) =>
  request.headers.get('Authorization') ===
  `Bearer ${env.XP_INTERACTION_SECRET}`;
const reply = (content) => ({
  type: 4,
  data: { content, flags: 64, allowed_mentions: { parse: [] } },
});

export function interactionAcknowledgement(payload) {
  const id = payload.data?.custom_id ?? '';
  const shop = /^xe:(page|select|buy|confirm|cancel):/.test(id);
  if (
    shop &&
    id.split(':')[2] === payload.member.user.id &&
    payload.message?.flags & 64
  )
    return { type: 6 };
  const ephemeral =
    shop ||
    payload.data?.name === '상점' ||
    id.startsWith('xe:p:') ||
    /^xe:r(join|draw):/.test(id) ||
    ['홀짝', '주사위'].includes(payload.data?.name);
  return { type: 5, data: { flags: ephemeral ? 64 : 0 } };
}

export async function verifyDiscordInteraction(
  request,
  env,
  raw,
  now = Date.now(),
) {
  const signature = request.headers.get('X-Signature-Ed25519');
  const timestamp = request.headers.get('X-Signature-Timestamp');
  if (
    !/^[a-f0-9]{128}$/i.test(signature ?? '') ||
    !/^\d{10}$/.test(timestamp ?? '') ||
    Math.abs(now - Number(timestamp) * 1000) > 300000
  )
    return false;
  const key = await crypto.subtle.importKey(
    'raw',
    bytes(env.DISCORD_PUBLIC_KEY),
    { name: 'Ed25519' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify(
    'Ed25519',
    key,
    bytes(signature),
    new TextEncoder().encode(timestamp + raw),
  );
}

async function patch(payload, data) {
  const response = await fetch(
    `https://discord.com/api/v10/webhooks/${payload.application_id}/${payload.token}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: data.content,
        embeds: data.embeds ?? [],
        attachments: [],
        components: data.components ?? [],
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!response.ok)
    throw new Error(`Discord followup returned ${response.status}.`);
}

function statusMessage(state, sourceId) {
  if (state.state === 'rejected')
    return { content: text.wrongGuild, components: [] };
  const content =
    state.state === 'cancelled'
      ? state.reason === 'unavailable'
        ? text.rejected
        : text.cancelled
      : state.state === 'completed'
        ? state.summary || text.completed
        : ['applied', 'uncertain'].includes(state.state) && state.summary
          ? state.summary
          : state.state === 'applied'
            ? text.applied
            : ['queued', 'running', 'dispatching'].includes(state.state)
              ? text.pending
              : text.uncertain;
  return {
    content: content.length > 2000 ? '' : content,
    ...(content.length > 2000 ? { embeds: [{ description: content }] } : {}),
    components: ['cancelled', 'completed'].includes(state.state)
      ? []
      : [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 2,
                label: text.statusButton,
                custom_id: `xi:status:${sourceId}`,
              },
            ],
          },
        ],
  };
}

export class XpInteractionCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async upstream(action, job, timeout = 5000) {
    const response = await this.env.PRIVATE_API.fetch(
      `${this.env.XP_INTERNAL_ORIGIN}/internal/interactions/${action}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.env.XP_INTERACTION_SECRET}`,
        },
        body: JSON.stringify(job.envelope),
        signal: AbortSignal.timeout(timeout),
        redirect: 'manual',
      },
    );
    if (response.status !== 200)
      throw new Error(
        `Oracle interaction endpoint returned ${response.status}.`,
      );
    const result = await response.json();
    if (
      ![
        'running',
        'applied',
        'completed',
        'cancelled',
        'uncertain',
        'rejected',
      ].includes(result.state) ||
      (result.summary !== null &&
        result.summary !== undefined &&
        typeof result.summary !== 'string')
    )
      throw new Error('Invalid Oracle interaction status.');
    return result;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/control') {
      if (request.method === 'GET') {
        const value = await this.ctx.storage.get('control');
        return json(value?.until > Date.now() ? value : { mode: 'normal' });
      }
      const body = await request.json();
      if (
        !['normal', 'maintenance'].includes(body.mode) ||
        (body.mode === 'maintenance' &&
          (!Number.isSafeInteger(body.until) ||
            body.until <= Date.now() ||
            body.until > Date.now() + 1800000))
      )
        return json({ error: 'INVALID_CONTROL' }, 400);
      await this.ctx.storage.put('control', body);
      return json(body);
    }
    if (path === '/enqueue') {
      const body = await request.json();
      const accepted = await this.ctx.blockConcurrencyWhile(async () => {
        const storage = this.ctx.storage;
        const existing = await storage.get('job');
        if (existing && existing.fingerprint !== body.fingerprint) return false;
        if (!existing) {
          const pending = storage.put('job', {
            ...body,
            state: 'queued',
            createdAt: Date.now(),
          });
          await Promise.all([pending, storage.setAlarm(Date.now() + 1)]);
        }
        return true;
      });
      return accepted
        ? json({ accepted: true })
        : json({ error: 'CONFLICT' }, 409);
    }
    if (path === '/lookup') {
      const body = await request.json();
      const job = await this.ctx.storage.get('job');
      if (!job) return json({ state: 'expired', summary: text.expired });
      if (job.envelope.payload.member.user.id !== body.userId)
        return json({ state: 'denied', summary: text.otherUser });
      if (!['completed', 'cancelled'].includes(job.state)) {
        try {
          const result = await this.upstream(
            Date.now() >= job.envelope.deadline ? 'cancel' : 'status',
            job,
          );
          Object.assign(job, result);
          await this.ctx.storage.put('job', job);
        } catch (error) {
          console.error('Discord interaction result lookup failed.', {
            id: job.envelope.payload.id,
            message: error.message,
          });
          return json({ state: 'uncertain' });
        }
      }
      return json({
        state: job.state,
        reason: job.reason,
        summary: job.summary,
      });
    }
    return json({ error: 'NOT_FOUND' }, 404);
  }

  async alarm() {
    const job = await this.ctx.storage.get('job');
    if (!job) return;
    if (Date.now() >= job.createdAt + 86400000) {
      await this.ctx.storage.deleteAll();
      return;
    }
    if (
      ['completed', 'cancelled', 'uncertain', 'rejected'].includes(job.state)
    ) {
      await this.ctx.storage.setAlarm(job.createdAt + 86400000);
      return;
    }
    let result;
    try {
      if (job.sourceId) {
        const response = await stub(this.env, job.sourceId).fetch(
          'https://coordinator/lookup',
          {
            method: 'POST',
            body: JSON.stringify({
              userId: job.envelope.payload.member.user.id,
            }),
          },
        );
        result = await response.json();
        await patch(
          job.envelope.payload,
          ['denied', 'expired'].includes(result.state)
            ? { content: result.summary }
            : statusMessage(result, job.sourceId),
        );
        job.state = 'completed';
      } else {
        if (job.state === 'queued' && Date.now() < job.envelope.deadline) {
          job.state = 'dispatching';
          await this.ctx.storage.put('job', job);
          result = await this.upstream(
            'execute',
            job,
            Math.max(1, job.envelope.deadline - Date.now()),
          );
        } else result = await this.upstream('cancel', job);
        if (
          result.state === 'running' ||
          (result.active && result.state === 'applied')
        ) {
          await this.ctx.storage.setAlarm(
            Math.max(Date.now() + 5000, job.envelope.deadline + 1),
          );
          return;
        }
        Object.assign(job, result);
        if (!result.delivered)
          await patch(
            job.envelope.payload,
            statusMessage(result, job.envelope.payload.id),
          );
      }
    } catch (error) {
      console.error('Discord interaction dispatch failed.', {
        id: job.envelope.payload.id,
        message: error.message,
      });
      if (job.sourceId) {
        job.state = 'uncertain';
        try {
          await patch(job.envelope.payload, statusMessage(job, job.sourceId));
        } catch (replyError) {
          console.error('Discord result lookup notice failed.', {
            id: job.envelope.payload.id,
            message: replyError.message,
          });
        }
        await this.ctx.storage.put('job', job);
        await this.ctx.storage.setAlarm(job.createdAt + 86400000);
        return;
      }
      try {
        result = await this.upstream('cancel', job);
        Object.assign(job, result);
        if (result.state === 'running') {
          await this.ctx.storage.put('job', job);
          await this.ctx.storage.setAlarm(
            Math.max(Date.now() + 5000, job.envelope.deadline + 1),
          );
          return;
        }
        if (result.active && result.state === 'applied') {
          await this.ctx.storage.put('job', job);
          await this.ctx.storage.setAlarm(Date.now() + 5000);
          return;
        }
        if (!result.delivered)
          await patch(
            job.envelope.payload,
            statusMessage(result, job.envelope.payload.id),
          );
      } catch (recoveryError) {
        console.error(
          'Discord interaction cancellation could not be confirmed.',
          { id: job.envelope.payload.id, message: recoveryError.message },
        );
        job.state = 'uncertain';
        try {
          await patch(
            job.envelope.payload,
            statusMessage(job, job.sourceId ?? job.envelope.payload.id),
          );
        } catch (replyError) {
          console.error('Discord outage notice failed.', {
            id: job.envelope.payload.id,
            message: replyError.message,
          });
        }
      }
    }
    await this.ctx.storage.put('job', job);
    await this.ctx.storage.setAlarm(job.createdAt + 86400000);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (
      !/^[a-f0-9]{64}$/i.test(env.DISCORD_PUBLIC_KEY ?? '') ||
      !/^[a-f0-9]{64}$/.test(env.XP_INTERACTION_SECRET ?? '') ||
      !env.INTERACTIONS ||
      !env.PRIVATE_API
    ) {
      console.error('Discord interaction Worker is not configured.');
      return json({ error: 'UNAVAILABLE' }, 503);
    }
    if (url.pathname === '/health' && request.method === 'GET')
      return json({ ready: true, transport: 'http', timeoutSeconds: 30 });
    if (url.pathname === '/control') {
      if (!auth(request, env)) return json({ error: 'FORBIDDEN' }, 403);
      return stub(env, 'control').fetch(request);
    }
    if (url.pathname !== '/interactions' || request.method !== 'POST')
      return json({ error: 'NOT_FOUND' }, 404);
    try {
      const declared = request.headers.get('Content-Length');
      if (
        declared !== null &&
        (!/^\d+$/.test(declared) || Number(declared) > 65536)
      )
        return json({ error: 'BODY_TOO_LARGE' }, 413);
      const reader = request.body?.getReader();
      if (!reader) return json({ error: 'INVALID_REQUEST' }, 400);
      const chunks = [];
      let length = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 65536) {
          await reader.cancel();
          return json({ error: 'BODY_TOO_LARGE' }, 413);
        }
        chunks.push(value);
      }
      const all = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(all);
      if (!(await verifyDiscordInteraction(request, env, raw)))
        return json({ error: 'INVALID_SIGNATURE' }, 401);
      const payload = JSON.parse(raw);
      if (payload.type === 1) return json({ type: 1 });
      if (
        payload.application_id !== env.DISCORD_APPLICATION_ID ||
        !snowflake(payload.guild_id) ||
        !snowflake(payload.id) ||
        !snowflake(payload.member?.user?.id) ||
        ![2, 3].includes(payload.type)
      )
        return json(reply(text.unavailable));
      const control = await stub(env, 'control')
        .fetch('https://coordinator/control')
        .then((response) => response.json());
      if (control.mode === 'maintenance') return json(reply(text.maintenance));
      const sourceId = /^xi:status:(\d{17,20})$/.exec(
        payload.data?.custom_id ?? '',
      )?.[1];
      const acknowledgement = sourceId
        ? { type: 5, data: { flags: 64 } }
        : interactionAcknowledgement(payload);
      const receivedAt = Date.now();
      const envelope = {
        payload,
        receivedAt,
        deadline: receivedAt + 30000,
        acknowledgement: acknowledgement.type,
        flags: acknowledgement.data?.flags ?? 0,
      };
      const accepted = await stub(env, payload.id).fetch(
        'https://coordinator/enqueue',
        {
          method: 'POST',
          body: JSON.stringify({
            envelope,
            fingerprint: await digest(raw),
            ...(sourceId ? { sourceId } : {}),
          }),
        },
      );
      if (!accepted.ok) return json(reply(text.unavailable));
      return json(acknowledgement);
    } catch (error) {
      console.error('Discord interaction intake failed.', {
        name: error.name,
        message: error.message,
      });
      return json({ error: 'UNAVAILABLE' }, 503);
    }
  },
};
