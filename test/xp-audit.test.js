import { expect } from 'chai';
import { beforeEach, afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { XpStore } from '../src/xp-store.js';
import { XpError } from '../src/xp-errors.js';
import {
  recordXpDiagnostic,
  readXpAudit,
  diagnosticLevel,
  auditRequestRoute,
} from '../src/xp-audit.js';
import { handleXpInteraction } from '../src/xp-bot.js';

const guildId = '111111111111111111';
const actorId = '222222222222222222';
const url = (query = '') => new URL(`https://test.invalid/api/audit${query}`);
describe('Persisted diagnostics and audit search', () => {
  let store;
  beforeEach(() => {
    store = new XpStore(':memory:');
    for (const method of ['log', 'warn', 'error']) sinon.stub(console, method);
  });
  afterEach(() => {
    store.close();
    sinon.restore();
  });
  const insert = (db, guild, actor, action, details, at = 1000) =>
    db
      .prepare(
        'INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
      )
      .run(guild, actor, action, JSON.stringify(details), at);

  it('stores safe cause/code/callsites without messages, credentials, bodies or private paths', () => {
    const secret = 'never-store-this-secret';
    const error = Object.assign(
      new Error(`https://discord.com/api/webhooks/123/${secret}`),
      {
        code: 10062,
        status: 404,
        requestBody: { token: secret },
        cause: Object.assign(new Error(secret), { code: 'ETIMEDOUT' }),
        stack: `Error: ${secret}\n at run (/private/home/xp-bot.js:32:4)\n at ${secret}\n`,
      },
    );
    const result = recordXpDiagnostic(
      store,
      guildId,
      {
        source: 'interaction',
        actorId,
        phase: 'acknowledgement',
        interactionId: '333333333333333333',
        traceId: 'trace-1',
        elapsedMs: 3123,
        token: secret,
        body: { secret },
        headers: { authorization: secret },
      },
      error,
    );
    expect(result.persisted).to.equal(true);
    const row = readXpAudit(store, guildId, url()).items[0];
    expect(row).to.include({
      actorId,
      action: 'diagnostic.interaction',
      level: 'error',
    });
    expect(row.details.error).to.include({
      name: 'Error',
      code: 10062,
      status: 404,
    });
    expect(row.details.error.frames).to.deep.equal(['xp-bot.js:32:4']);
    expect(row.details.error.cause).to.include({
      name: 'Error',
      code: 'ETIMEDOUT',
    });
    expect(JSON.stringify(row))
      .not.to.include(secret)
      .and.not.to.include('/private/home');
    expect(JSON.stringify(console.error.args)).not.to.include(secret);
  });

  it('classifies expected notices separately from operational warnings and unexpected failures', () => {
    expect(diagnosticLevel(new XpError('PVP_CLOSED'))).to.equal('notice');
    expect(diagnosticLevel(new XpError('GAME_TIMEOUT'))).to.equal('warning');
    expect(diagnosticLevel(new TypeError('private'))).to.equal('error');
    expect(diagnosticLevel(new XpError('INTERNAL_ERROR'))).to.equal('error');
    expect(
      auditRequestRoute(
        '/api/hosting/uploads/private-token/chunks/123?code=secret',
      ),
    ).to.equal('/api/hosting/uploads/:value/chunks/:value');
  });

  it('reports persistence failure explicitly without masking the original failure or writing finances', () => {
    const failed = {
      database: {
        prepare: () => {
          throw new Error('private database path');
        },
      },
    };
    expect(
      recordXpDiagnostic(
        failed,
        guildId,
        { source: 'api' },
        new Error('original'),
      ),
    ).to.deep.equal({ id: null, persisted: false });
    expect(
      console.error.args.some(
        ([message]) => message === 'XP diagnostic persistence failed.',
      ),
    ).to.equal(true);
    expect(JSON.stringify(console.error.args)).not.to.include(
      'private database path',
    );
    store.database
      .prepare(
        'INSERT INTO xp_members (guild_id,user_id,xp_milli) VALUES (?,?,?)',
      )
      .run(guildId, actorId, 123000);
    recordXpDiagnostic(store, guildId, { source: 'interaction', actorId });
    expect(
      store.database.prepare('SELECT xp_milli AS xp FROM xp_members').get().xp,
    ).to.equal(123000);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get().n,
    ).to.equal(0);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_jobs').get().n,
    ).to.equal(0);
  });

  it('preserves legacy details, names and IDs, guild isolation and filtered 100-row keyset pages', () => {
    const details = {
      reason: '한글 100%_ literal',
      userId: actorId,
      nested: { retained: true },
    };
    store.database
      .prepare(
        'INSERT INTO xp_member_names (guild_id,user_id,display_name,updated_at) VALUES (?,?,?,?)',
      )
      .run(guildId, actorId, '서버 별명', 1);
    for (let i = 0; i < 105; i += 1)
      insert(store.database, guildId, actorId, 'xp.adjust', details);
    insert(store.database, '444444444444444444', actorId, 'private.action', {
      private: true,
    });
    const first = readXpAudit(
      store,
      guildId,
      url('?limit=100&q=서버%20별명&action=xp.adjust'),
    );
    expect(first.items).to.have.length(100);
    expect(first.total).to.equal(105);
    expect(first.items[0]).to.include({
      actorId,
      actorDisplayName: '서버 별명',
      level: 'info',
      source: 'audit',
    });
    expect(first.items[0].details).to.deep.equal(details);
    expect(first.actions).to.deep.equal(['xp.adjust']);
    const next = readXpAudit(
      store,
      guildId,
      url(
        `?limit=100&q=서버%20별명&action=xp.adjust&before=${first.nextCursor}`,
      ),
    );
    expect(next.items).to.have.length(5);
    expect(next.nextCursor).to.equal(null);
    expect(next.total).to.equal(105);
    expect(
      new Set([...first.items, ...next.items].map((row) => row.id)).size,
    ).to.equal(105);
    expect(readXpAudit(store, guildId, url('?q=100%25_')).total).to.equal(105);
    expect(readXpAudit(store, guildId, url("?q=' OR 1=1 --")).total).to.equal(
      0,
    );
    expect(readXpAudit(store, guildId, url('?q=private')).total).to.equal(0);
  });

  it('combines error/source/action/actor/time filters without including expected notices as errors', () => {
    for (const [level, source, at] of [
      ['notice', 'interaction', 1000],
      ['error', 'interaction', 2000],
      ['warning', 'api', 3000],
    ])
      recordXpDiagnostic(store, guildId, {
        source,
        actorId,
        level,
        timestamp: at,
      });
    expect(readXpAudit(store, guildId, url('?level=problems')).total).to.equal(
      2,
    );
    const query = `?level=error&source=interaction&action=diagnostic.interaction&actorId=${actorId}&from=1970-01-01T00:00:02.000Z&to=1970-01-01T00:00:02.000Z`;
    expect(readXpAudit(store, guildId, url(query)).total).to.equal(1);
    expect(readXpAudit(store, guildId, url('?level=notice')).total).to.equal(1);
    for (const bad of [
      '?limit=101',
      '?limit=0',
      '?limit=1&limit=2',
      '?before=-1',
      '?level=bogus',
      '?source=bogus',
      '?actorId=bad',
      '?action=x%27',
      '?from=2026-02-30T00:00:00Z',
      '?from=1970-01-01T00:00:03Z&to=1970-01-01T00:00:01Z',
      '?unexpected=1',
      `?q=${'x'.repeat(201)}`,
    ])
      expect(() => readXpAudit(store, guildId, url(bad)), bad).to.throw(
        'INVALID_REQUEST',
      );
  });

  it('correlates initial acknowledgement and failed error reply with the original Discord error', async () => {
    const interaction = {
      id: '333333333333333333',
      user: { id: actorId },
      guildId,
      commandName: '주사위',
      isChatInputCommand: () => true,
      createdTimestamp: Date.now() - 3100,
      deferReply: async () => {
        throw Object.assign(new Error('private interaction token'), {
          code: 10062,
          status: 404,
        });
      },
      reply: async () => {
        throw Object.assign(new Error('private webhook token'), {
          code: 10062,
        });
      },
    };
    await handleXpInteraction(interaction, store, { guildId, active: true });
    const rows = readXpAudit(store, guildId, url()).items;
    expect(rows).to.have.length(2);
    expect(rows[1].details).to.include({
      phase: 'acknowledgement',
      traceId: interaction.id,
      command: '주사위',
    });
    expect(rows[1].details.error.code).to.equal(10062);
    expect(rows[0].details).to.include({
      phase: 'error-reply',
      relatedAuditId: rows[1].id,
      code: 'ERROR_RESPONSE_FAILED',
    });
    expect(rows.every((row) => row.level === 'error')).to.equal(true);
    expect(JSON.stringify(rows)).not.to.include('private');
  });

  it('records stopping and unavailable replies without inventing a successful result', async () => {
    const interaction = {
      id: '333333333333333333',
      user: { id: actorId },
      guildId,
      commandName: '출석',
      isChatInputCommand: () => true,
      deferReply: async () => {},
      editReply: async () => {},
    };
    await handleXpInteraction(interaction, store, { guildId, active: false });
    await handleXpInteraction(
      interaction,
      store,
      { guildId, active: true },
      () => true,
    );
    const rows = readXpAudit(store, guildId, url()).items;
    expect(rows.map((row) => row.details.code)).to.deep.equal([
      'STOPPING',
      'TRACKING_UNAVAILABLE',
    ]);
    expect(rows.map((row) => row.level)).to.deep.equal(['notice', 'warning']);
  });

  it('warns at exactly 2500ms acknowledgement age, including time queued before handling', async () => {
    sinon.useFakeTimers({ now: 5000, toFake: ['Date'] });
    for (const age of [2499, 2500]) {
      await handleXpInteraction(
        {
          id: `interaction-${age}`,
          user: { id: actorId },
          guildId,
          customId: 'xp:ranking:xp',
          createdTimestamp: 5000 - age,
          isChatInputCommand: () => false,
          isButton: () => true,
          deferReply: async () => {},
          editReply: async () => {},
        },
        store,
        { guildId, active: true, checkpoint() {} },
      );
    }
    const [slow, fast] = readXpAudit(store, guildId, url()).items;
    expect(slow.details).to.include({
      code: 'SLOW_ACKNOWLEDGEMENT',
      acknowledgementMs: 0,
      acknowledgementAgeMs: 2500,
      receivedAt: 5000,
    });
    expect(slow.level).to.equal('warning');
    expect(fast.details.code).to.equal('COMPLETED');
    expect(fast.level).to.equal('info');
  });

  it('preserves bounded upstream error causes without changing public error messages', () => {
    const upstream = Object.assign(new Error('private upstream token'), {
      code: 50013,
      status: 403,
    });
    const wrapped = new XpError('LOG_CHANNEL', { cause: upstream });
    upstream.cause = wrapped;
    expect(wrapped.message).to.equal('LOG_CHANNEL');
    recordXpDiagnostic(store, guildId, { source: 'log' }, wrapped);
    const record = readXpAudit(store, guildId, url()).items[0];
    expect(record.level).to.equal('warning');
    expect(record.details.error.cause).to.include({ code: 50013, status: 403 });
    expect(record.details.error.cause.cause.cause).to.equal(undefined);
    expect(JSON.stringify(record)).not.to.include('private upstream token');
    recordXpDiagnostic(
      store,
      guildId,
      { source: 'interaction' },
      Object.assign(new ReferenceError('private expression'), {
        code: 'InteractionAlreadyReplied',
      }),
    );
    const newest = readXpAudit(store, guildId, url()).items[0];
    expect(newest.details.error).to.include({
      name: 'ReferenceError',
      code: 'InteractionAlreadyReplied',
    });
    expect(JSON.stringify(newest)).not.to.include('private expression');
  });
});
