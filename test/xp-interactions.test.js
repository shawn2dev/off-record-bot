import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { Client } from 'discord.js';
import { XpStore } from '../src/xp-store.js';
import { XpInteractionService } from '../src/xp-interaction-service.js';
import { runXpInteraction } from '../src/xp-interaction-context.js';
import worker, {
  XpInteractionCoordinator,
  interactionAcknowledgement,
  verifyDiscordInteraction,
} from '../src/xp-interaction-worker.js';
import { handleXpInteraction, xpCommands } from '../src/xp-bot.js';
import { XpEconomy } from '../src/xp-economy.js';
import { XP_INTERACTION_KO } from '../src/xp-interaction-locale-ko.js';

const guildId = '111111111111111111';
const userId = '222222222222222222';
const applicationId = '333333333333333333';
const requestId = '444444444444444444';
const secret = 'a'.repeat(64);
const payload = (id = requestId) => ({
  id,
  application_id: applicationId,
  guild_id: guildId,
  type: 2,
  token: 'private-interaction-token',
  version: 1,
  channel_id: '555555555555555555',
  app_permissions: '8',
  locale: 'ko',
  guild_locale: 'ko',
  entitlements: [],
  authorizing_integration_owners: { 0: guildId },
  member: {
    user: { id: userId, username: 'tester', discriminator: '0', avatar: null },
    roles: [],
    permissions: '0',
    joined_at: '2026-01-01T00:00:00Z',
  },
  data: { id: '666666666666666666', type: 1, name: '레벨' },
});
const envelope = (now, id) => ({
  payload: payload(id),
  receivedAt: now,
  deadline: now + 30000,
  acknowledgement: 5,
  flags: 0,
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('Authoritative Discord HTTP execution and cancellation', () => {
  let store;
  let now;
  let service;
  let edits;
  let executions;
  let execute;
  const create = (options) =>
    new XpInteractionService({
      store,
      client: { application: { id: applicationId } },
      guildId,
      secret,
      isAvailable: () => true,
      clock: () => now,
      makeInteraction: (body) => ({
        id: body.payload.id,
        deferred: true,
        editReply: async (value) => {
          edits.push(value);
          return { id: 'message' };
        },
      }),
      execute: async (interaction) => {
        executions++;
        if (execute) await execute(interaction);
        else await interaction.editReply('완료');
      },
      ...options,
    });
  const change = () =>
    store.transaction(() => {
      store.database
        .prepare(
          'UPDATE xp_members SET xp_milli = xp_milli + 1000 WHERE guild_id = ? AND user_id = ?',
        )
        .run(guildId, userId);
    });
  const balance = () =>
    store.database
      .prepare(
        'SELECT xp_milli FROM xp_members WHERE guild_id = ? AND user_id = ?',
      )
      .get(guildId, userId).xp_milli;
  beforeEach(() => {
    now = Date.now();
    store = new XpStore(':memory:');
    store.database
      .prepare(
        'INSERT INTO xp_members (guild_id, user_id, xp_milli) VALUES (?, ?, 10000)',
      )
      .run(guildId, userId);
    edits = [];
    executions = 0;
    execute = undefined;
    service = create();
  });
  afterEach(() => {
    sinon.restore();
    store.close();
  });

  it('executes a duplicate request only once and persists the result with its XP change', async () => {
    execute = async (interaction) => {
      change();
      await interaction.editReply('지급 완료');
    };
    const body = envelope(now);
    assert.equal((await service.dispatch(body)).state, 'completed');
    assert.equal((await service.dispatch(body)).state, 'completed');
    assert.equal(balance(), 11000);
    assert.equal(executions, 1);
    assert.equal(service.status(requestId).summary, '지급 완료');
  });

  it('rejects conflicting payloads for the same interaction ID', async () => {
    const body = envelope(now);
    await service.dispatch(body);
    await assert.rejects(
      service.dispatch({
        ...body,
        payload: {
          ...body.payload,
          data: { ...body.payload.data, name: '선물' },
        },
      }),
      /Conflicting/,
    );
    assert.equal(executions, 1);
  });

  it('does not dispatch a second concurrent delivery', async () => {
    const gate = deferred();
    execute = async (interaction) => {
      await gate.promise;
      change();
      await interaction.editReply('완료');
    };
    const body = envelope(now);
    const first = service.dispatch(body);
    assert.equal((await service.dispatch(body)).state, 'running');
    assert.equal(executions, 1);
    gate.resolve();
    await first;
    assert.equal(balance(), 11000);
  });

  it('cancels a delayed request before it executes and permanently fences late delivery', async () => {
    const body = envelope(now);
    now += 30000;
    assert.equal((await service.dispatch(body)).state, 'cancelled');
    assert.equal((await service.dispatch(body)).state, 'cancelled');
    assert.equal(executions, 0);
    assert.equal(balance(), 10000);
  });

  it('rolls back changes when the 30-second deadline is crossed inside a transaction', async () => {
    const body = envelope(now);
    service.record(body);
    assert.throws(
      () =>
        runXpInteraction(
          { id: requestId, database: store.database, clock: () => now },
          () => {
            store.transaction(() => {
              change();
              now = body.deadline;
            });
          },
        ),
      (error) => error.code === 'INTERACTION_CANCELLED',
    );
    assert.equal(balance(), 10000);
    assert.equal(service.cancel(body).state, 'cancelled');
  });

  it('atomically cancels an in-flight request before its write and rejects the later transaction', async () => {
    const gate = deferred();
    execute = async (interaction) => {
      await gate.promise;
      change();
      await interaction.editReply('완료');
    };
    const body = envelope(now);
    const task = service.dispatch(body);
    now += 30000;
    assert.equal(service.cancel(body).state, 'cancelled');
    gate.resolve();
    assert.equal((await task).state, 'cancelled');
    assert.equal(balance(), 10000);
    assert.equal(edits.length, 0);
  });

  it('never cancels a committed transaction or repeats it after response loss', async () => {
    const gate = deferred();
    execute = async (interaction) => {
      change();
      await gate.promise;
      await interaction.editReply('완료');
    };
    const body = envelope(now);
    const task = service.dispatch(body);
    now += 30000;
    assert.equal(service.cancel(body).state, 'applied');
    gate.resolve();
    assert.equal((await task).state, 'completed');
    assert.equal((await service.dispatch(body)).state, 'completed');
    assert.equal(balance(), 11000);
  });

  it('does not treat a delivered animation frame as a completed request', async () => {
    execute = async (interaction) => {
      interaction.xpFinalResponse = false;
      await interaction.editReply('진행 중');
    };
    const body = envelope(now);
    assert.equal((await service.dispatch(body)).state, 'running');
    assert.equal(service.status(requestId).delivered, false);
    assert.equal(service.status(requestId).summary, null);
    now += 30000;
    assert.equal(service.cancel(body).state, 'cancelled');
    assert.equal(balance(), 10000);
  });

  it('retains a successful attendance result when all final-message retries fail without replaying XP', async () => {
    let attempts = 0;
    service = create({
      makeInteraction: () => ({
        commandName: '출석',
        guildId,
        user: { id: userId },
        deferred: true,
        isChatInputCommand: () => true,
        async editReply() {
          attempts += 1;
          throw new DOMException('Request timed out', 'AbortError');
        },
      }),
    });
    execute = (interaction) =>
      handleXpInteraction(interaction, store, {
        guildId,
        active: true,
        checkpoint() {},
      });
    const body = envelope(now);
    const result = await service.dispatch(body);
    assert.equal(result.state, 'uncertain');
    assert.equal(result.delivered, false);
    assert.match(result.summary, /출석이 완료되었습니다/);
    assert.doesNotMatch(result.summary, /처리하지 못했습니다/);
    assert.equal(balance(), 510000);
    assert.equal(attempts, 3);
    await service.dispatch(body);
    assert.equal(executions, 1);
    assert.equal(balance(), 510000);
    assert.equal(attempts, 3);
  });

  it('recovers a pending request as cancelled and an applied request as uncertain after restart', async () => {
    const first = envelope(now);
    service.record(first);
    const second = envelope(now, '777777777777777777');
    service.record(second);
    runXpInteraction(
      { id: second.payload.id, database: store.database, clock: () => now },
      change,
    );
    const restarted = create();
    assert.equal((await restarted.dispatch(first)).state, 'cancelled');
    assert.equal((await restarted.dispatch(second)).state, 'uncertain');
    assert.equal(executions, 0);
    assert.equal(balance(), 11000);
  });

  it('does not classify rolled-back writes as successfully applied', () => {
    const body = envelope(now);
    service.record(body);
    assert.throws(
      () =>
        runXpInteraction(
          { id: requestId, database: store.database, clock: () => now },
          () => {
            store.transaction(() => {
              change();
              throw new Error('rollback');
            });
          },
        ),
      /rollback/,
    );
    assert.equal(balance(), 10000);
    assert.equal(service.cancel(body).state, 'cancelled');
  });

  it('fails startup when the HTTP application ID is missing or invalid', () => {
    for (const applicationId of [undefined, 'invalid']) {
      assert.throws(
        () => create({ client: new Client({ intents: [] }), applicationId }),
        /valid Discord application ID/,
      );
    }
  });

  it('uses the existing Discord.js option resolver for HTTP slash commands', () => {
    const client = new Client({ intents: [] });
    const actual = create({
      client,
      applicationId,
      makeInteraction: undefined,
    });
    const body = envelope(now);
    assert.equal(client.application, null);
    assert.equal(actual.validate(body).id, requestId);
    body.payload.data.options = [{ name: '목표', type: 4, value: 10 }];
    const interaction = actual.interaction(body);
    assert.equal(interaction.options.getInteger('목표'), 10);
    assert.equal(interaction.user.id, userId);
    assert.equal(interaction.guildId, guildId);
    assert.equal(interaction.isChatInputCommand(), true);
    assert.equal(interaction.deferred, true);
  });

  it('keeps button and select-menu types, values, message IDs and ephemeral state', () => {
    const client = new Client({ intents: [] });
    const actual = create({
      client,
      applicationId,
      makeInteraction: undefined,
    });
    for (const type of [2, 3]) {
      const body = envelope(now);
      body.acknowledgement = 6;
      body.payload.type = 3;
      body.payload.data = {
        component_type: type,
        custom_id: `xe:select:${userId}:0`,
        values: ['product'],
      };
      body.payload.message = {
        id: '888888888888888888',
        channel_id: body.payload.channel_id,
        author: { id: applicationId, username: 'bot' },
        timestamp: new Date(now).toISOString(),
        content: '',
        embeds: [],
        attachments: [],
        components: [],
        flags: 64,
      };
      const interaction = actual.interaction(body);
      assert.equal(
        type === 2 ? interaction.isButton() : interaction.isStringSelectMenu(),
        true,
      );
      assert.equal(interaction.message.id, body.payload.message.id);
      assert.equal(interaction.ephemeral, true);
      if (type === 3) assert.deepEqual(interaction.values, ['product']);
    }
  });

  it('does not acknowledge an HTTP interaction twice in the existing bot handler', async () => {
    const interaction = {
      id: requestId,
      user: { id: userId },
      commandName: 'unknown',
      guildId,
      deferred: true,
      isChatInputCommand: () => true,
      deferReply: () => {
        throw new Error('double acknowledgement');
      },
      editReply: async (value) => {
        edits.push(value);
      },
      options: {},
      createdTimestamp: now,
    };
    await handleXpInteraction(interaction, store, { guildId, active: false });
    assert.equal(edits.length, 1);
  });

  it('checks the internal secret, application, guild, acknowledgement and deadline', () => {
    assert.equal(
      service.authorized({ headers: { authorization: `Bearer ${secret}` } }),
      true,
    );
    assert.equal(
      service.authorized({ headers: { authorization: 'wrong' } }),
      false,
    );
    for (const mutate of [
      (body) => {
        body.deadline++;
      },
      (body) => {
        body.payload.guild_id = userId;
      },
      (body) => {
        body.payload.application_id = guildId;
      },
      (body) => {
        body.flags = 8;
      },
    ]) {
      const body = envelope(now);
      mutate(body);
      assert.throws(() => service.record(body), /Invalid/);
    }
  });

  it('authenticates internal HTTP routes and confirms cancellation only after the deadline', async () => {
    const server = createServer((request, response) => {
      void service.handleHttp(request, response);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/internal/interactions/`;
    const body = envelope(now);
    const call = (action) =>
      fetch(url + action, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify(body),
      }).then((response) => response.json());
    try {
      assert.equal((await fetch(url + 'health')).status, 403);
      assert.equal(
        (
          await (
            await fetch(url + 'health', {
              headers: { Authorization: `Bearer ${secret}` },
            })
          ).json()
        ).applicationId,
        applicationId,
      );
      assert.equal((await call('cancel')).state, 'running');
      now += 30000;
      assert.equal((await call('cancel')).state, 'cancelled');
      assert.equal((await call('execute')).state, 'cancelled');
      assert.equal(balance(), 10000);
      assert.equal(executions, 0);
    } finally {
      server.closeIdleConnections();
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('routes real HTTP commands through the existing handler and deduplicates a real gift ledger', async () => {
    const target = '777777777777777777';
    store.activate(guildId, target, now, 1);
    const economy = new XpEconomy(store, {
      guildId,
      clock: () => now,
      discord: {
        member: async (id) => ({
          userId: id,
          roleIds: [],
          bot: false,
          joinedAt: 1,
          displayName: '시험 회원',
          nickname: null,
          manageable: true,
        }),
      },
    });
    const client = new Client({ intents: [] });
    const tracker = { guildId, active: true, checkpoint() {} };
    const actual = create({
      client,
      applicationId,
      makeInteraction: undefined,
      execute: (interaction) =>
        handleXpInteraction(interaction, store, tracker, () => false, economy),
    });
    const construct = actual.interaction.bind(actual);
    actual.makeInteraction = (body) => {
      actual.makeInteraction = undefined;
      const interaction = construct(body);
      actual.makeInteraction = make;
      interaction.editReply = async (value) => {
        edits.push(value);
        return { id: 'message' };
      };
      return interaction;
    };
    const make = actual.makeInteraction;
    try {
      let index = 0;
      for (const name of ['레벨', '출석', '순위', '통계', '상점']) {
        assert.equal(
          xpCommands().some((command) => command.name === name),
          true,
        );
        const body = envelope(
          now,
          String(800000000000000000n + BigInt(index++)),
        );
        body.payload.data.name = name;
        assert.equal((await actual.dispatch(body)).state, 'completed');
        assert.equal(edits.length > 0, true);
      }
      const body = envelope(now, '899999999999999999');
      body.payload.data.name = '경험치선물';
      assert.equal(
        xpCommands().some((command) => command.name === '경험치선물'),
        true,
      );
      body.payload.data.options = [
        { name: '대상', type: 6, value: target },
        { name: '경험치', type: 3, value: '1' },
      ];
      body.payload.data.resolved = {
        users: {
          [target]: {
            id: target,
            username: 'target',
            discriminator: '0',
            avatar: null,
          },
        },
      };
      await actual.dispatch(body);
      await actual.dispatch(body);
      assert.equal(
        store.database
          .prepare(
            "SELECT COUNT(*) AS n FROM xp_ledger WHERE kind = 'gift_send'",
          )
          .get().n,
        1,
      );
      assert.equal(
        store.database
          .prepare(
            "SELECT COUNT(*) AS n FROM xp_ledger WHERE kind = 'gift_receive'",
          )
          .get().n,
        1,
      );
    } finally {
      await economy.close();
    }
  });
});

class Storage {
  constructor() {
    this.values = new Map();
    this.alarms = [];
  }
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    this.values.set(key, structuredClone(value));
  }
  async setAlarm(time) {
    this.alarms.push(time);
  }
  async deleteAll() {
    this.values.clear();
  }
  async transaction(action) {
    const previous = this.running ?? Promise.resolve();
    let release;
    this.running = new Promise((done) => {
      release = done;
    });
    await previous;
    try {
      return await action(this);
    } finally {
      release();
    }
  }
}

describe('Cloudflare signed interaction intake and durable coordination', () => {
  let env;
  let coordinators;
  let calls;
  let outcome;
  let privateKey;
  let patches;
  beforeEach(async () => {
    const key = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ]);
    privateKey = key.privateKey;
    const publicKey = Buffer.from(
      await crypto.subtle.exportKey('raw', key.publicKey),
    ).toString('hex');
    calls = [];
    patches = [];
    outcome = { state: 'completed', delivered: true, summary: '완료' };
    coordinators = new Map();
    env = {
      DISCORD_PUBLIC_KEY: publicKey,
      DISCORD_APPLICATION_ID: applicationId,
      DISCORD_GUILD_ID: guildId,
      XP_INTERACTION_SECRET: secret,
      XP_INTERNAL_ORIGIN: 'http://private.invalid',
      PRIVATE_API: {
        fetch: async (url, options) => {
          calls.push({ url, body: JSON.parse(options.body) });
          if (outcome instanceof Error) throw outcome;
          return Response.json(outcome);
        },
      },
    };
    env.INTERACTIONS = {
      idFromName: (name) => name,
      get: (name) => {
        if (!coordinators.has(name))
          coordinators.set(
            name,
            new XpInteractionCoordinator(
              {
                storage: new Storage(),
                blockConcurrencyWhile(action) {
                  return this.storage.transaction(action);
                },
              },
              env,
            ),
          );
        return {
          fetch: (input, init) =>
            coordinators
              .get(name)
              .fetch(
                input instanceof Request ? input : new Request(input, init),
              ),
        };
      },
    };
    sinon.stub(globalThis, 'fetch').callsFake(async (url, options) => {
      patches.push(JSON.parse(options.body));
      return Response.json({ id: 'message' });
    });
  });
  afterEach(() => sinon.restore());
  const signed = async (
    body,
    timestamp = String(Math.floor(Date.now() / 1000)),
  ) => {
    const raw = JSON.stringify(body);
    const signature = Buffer.from(
      await crypto.subtle.sign(
        'Ed25519',
        privateKey,
        new TextEncoder().encode(timestamp + raw),
      ),
    ).toString('hex');
    return new Request('https://edge.invalid/interactions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': signature,
      },
      body: raw,
    });
  };
  const intake = async (body) => worker.fetch(await signed(body), env);

  it('verifies Ed25519 signatures and answers Discord PING without contacting Oracle', async () => {
    assert.deepEqual(await (await intake({ type: 1 })).json(), { type: 1 });
    assert.equal(calls.length, 0);
    const request = await signed({ type: 1 });
    assert.equal(
      await verifyDiscordInteraction(request, env, '{"type":2}'),
      false,
    );
    assert.equal(
      (await worker.fetch(await signed({ type: 1 }, '1000000000'), env)).status,
      401,
    );
    assert.equal(
      (
        await worker.fetch(
          new Request('https://edge.invalid/interactions', {
            method: 'POST',
            body: '{}',
          }),
          env,
        )
      ).status,
      401,
    );
  });

  it('durably accepts duplicate deliveries but dispatches only once', async () => {
    const body = payload();
    const request = await signed(body);
    assert.equal((await worker.fetch(request.clone(), env)).status, 200);
    assert.equal((await worker.fetch(request.clone(), env)).status, 200);
    const coordinator = coordinators.get(requestId);
    await coordinator.alarm();
    await coordinator.alarm();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.endsWith('/execute'), true);
    assert.equal(patches.length, 0);
  });

  it('keeps the first admission deadline under concurrent duplicate intake', async () => {
    const request = await signed(payload());
    const results = await Promise.all([
      worker.fetch(request.clone(), env),
      worker.fetch(request.clone(), env),
    ]);
    assert.equal(
      results.every((response) => response.status === 200),
      true,
    );
    const coordinator = coordinators.get(requestId);
    assert.equal(coordinator.ctx.storage.alarms.length, 1);
    await coordinator.alarm();
    assert.equal(calls.length, 1);
  });

  it('shows maintenance without dispatching and rejects unauthorized control writes', async () => {
    const control = () =>
      new Request('https://edge.invalid/control', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${secret}` },
        body: JSON.stringify({
          mode: 'maintenance',
          until: Date.now() + 60000,
        }),
      });
    assert.equal((await worker.fetch(control(), env)).status, 200);
    assert.equal(
      (await (await intake(payload())).json()).data.content,
      XP_INTERACTION_KO.maintenance,
    );
    assert.equal(calls.length, 0);
    assert.equal(
      (await worker.fetch(new Request('https://edge.invalid/control'), env))
        .status,
      403,
    );
  });

  it('retains public vs ephemeral replies and ephemeral shop updates', () => {
    assert.deepEqual(interactionAcknowledgement(payload()), {
      type: 5,
      data: { flags: 0 },
    });
    for (const name of ['상점', '홀짝', '주사위']) {
      const body = payload();
      body.data.name = name;
      assert.equal(interactionAcknowledgement(body).data.flags, 64);
    }
    const body = payload();
    body.type = 3;
    body.data = { component_type: 3, custom_id: `xe:select:${userId}:0` };
    body.message = { flags: 64 };
    assert.deepEqual(interactionAcknowledgement(body), { type: 6 });
    body.member.user.id = guildId;
    assert.equal(interactionAcknowledgement(body).type, 5);
  });

  it('only displays cancellation after Oracle confirms it', async () => {
    outcome = { state: 'cancelled', delivered: false };
    await intake(payload());
    await coordinators.get(requestId).alarm();
    assert.equal(patches[0].content, XP_INTERACTION_KO.cancelled);
    assert.deepEqual(patches[0].components, []);
  });

  it('recovers long stored results within Discord message limits without losing the summary or repeating execution', async () => {
    const summary = '정산 결과 '.repeat(500);
    outcome = { state: 'uncertain', delivered: false, summary };
    await intake(payload());
    await coordinators.get(requestId).alarm();
    assert.equal(calls.length, 1);
    assert.ok((patches[0].content ?? '').length <= 2000);
    assert.equal(patches[0].embeds[0].description, summary);
    assert.equal(
      patches[0].components[0].components[0].custom_id,
      `xi:status:${requestId}`,
    );
    assert.deepEqual(patches[0].allowed_mentions, { parse: [] });
    await coordinators.get(requestId).alarm();
    assert.equal(calls.length, 1);
  });

  it('never claims cancellation or redispatches a write during an Oracle outage', async () => {
    outcome = new Error('network unavailable');
    await intake(payload());
    await coordinators.get(requestId).alarm();
    await coordinators.get(requestId).alarm();
    assert.equal(
      calls.filter((call) => call.url.endsWith('/execute')).length,
      1,
    );
    assert.equal(patches[0].content, XP_INTERACTION_KO.uncertain);
    assert.equal(
      patches[0].components[0].components[0].custom_id,
      `xi:status:${requestId}`,
    );
    assert.equal(
      patches.some((value) => value.content === XP_INTERACTION_KO.cancelled),
      false,
    );
  });

  it('does not overwrite an active applied result with an obsolete notice', async () => {
    outcome = { state: 'applied', active: true, delivered: false };
    await intake(payload());
    await coordinators.get(requestId).alarm();
    assert.equal(patches.length, 0);
    assert.equal(
      coordinators.get(requestId).ctx.storage.alarms.at(-1) > Date.now(),
      true,
    );
  });

  it('queries the original request without executing another trade and restricts it to its owner', async () => {
    await intake(payload());
    await coordinators.get(requestId).alarm();
    const lookup = (user) =>
      env.INTERACTIONS.get(requestId)
        .fetch('https://coordinator/lookup', {
          method: 'POST',
          body: JSON.stringify({ userId: user }),
        })
        .then((response) => response.json());
    assert.equal((await lookup(userId)).state, 'completed');
    assert.equal((await lookup(guildId)).state, 'denied');
    const query = payload('999999999999999999');
    query.type = 3;
    query.data = { component_type: 2, custom_id: `xi:status:${requestId}` };
    assert.equal((await (await intake(query)).json()).data.flags, 64);
    await coordinators.get(query.id).alarm();
    assert.equal(calls.length, 1);
    assert.equal(patches[0].content, '완료');
  });

  it('does not repeat execution when an alarm resumes after dispatch was recorded', async () => {
    await intake(payload());
    const coordinator = coordinators.get(requestId);
    const job = await coordinator.ctx.storage.get('job');
    job.state = 'dispatching';
    await coordinator.ctx.storage.put('job', job);
    outcome = { state: 'cancelled', delivered: false };
    await coordinator.alarm();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.endsWith('/cancel'), true);
  });

  it('rejects oversized bodies and defers active-guild authorization to Oracle', async () => {
    const request = new Request('https://edge.invalid/interactions', {
      method: 'POST',
      body: 'a'.repeat(65537),
    });
    assert.equal((await worker.fetch(request, env)).status, 413);
    const body = payload();
    body.guild_id = userId;
    outcome = { state: 'rejected', reason: 'guild', delivered: false };
    assert.equal((await (await intake(body)).json()).type, 5);
    await coordinators.get(requestId).alarm();
    assert.equal(calls.length, 1);
    assert.equal(patches[0].content, XP_INTERACTION_KO.wrongGuild);
  });
});
