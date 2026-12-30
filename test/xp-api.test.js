import { expect } from 'chai';
import { beforeEach, afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { XpStore } from '../src/xp-store.js';
import { XpLogs } from '../src/xp-logs.js';
import { emptySantaReplay } from './santa-replay-fixture.js';
import { XpAuth } from '../src/xp-auth.js';
import { readXpApiConfig, startXpApi, XpApi } from '../src/xp-api.js';
import { readXpDashboardUrl } from '../src/xp-api-config.js';
import { XpApiLimits, XpApiGate, xpRequestIp } from '../src/xp-api-limits.js';
import { XP_OWNER_ID } from '../src/xp-settings.js';
import { XpError } from '../src/xp-errors.js';
import { xpApiError } from '../src/xp-api-errors.js';
import {
  PROFILE_ROLES,
  PROFILE_TIER_DIVIDERS,
} from '../src/xp-profile-identity.js';

const USER = '123456789012345678';
const GUILD = '234567890123456789';
const APP = '345678901234567890';
const LOCAL_DASHBOARD = 'http://localhost:3000/';
const owner = { userId: XP_OWNER_ID, roleIds: [] };
describe('Guild switch response ordering', () => {
  it('starts database restoration only after its own response and not another finishing request', async () => {
    let finishRead, finishRestore;
    const restored = [];
    const api = {
      inFlight: new Set(),
      onDatabaseRestore: (id) => restored.push(id),
      handle(request, response, operation) {
        return new Promise((resolve) => {
          if (request === 'restore') {
            operation.restore = 'prepared-db';
            finishRestore = resolve;
          } else finishRead = resolve;
        });
      },
    };
    const read = XpApi.prototype.run.call(api, 'read');
    const restore = XpApi.prototype.run.call(api, 'restore');
    finishRead();
    await read;
    expect(restored).to.deep.equal([]);
    finishRestore();
    await restore;
    expect(restored).to.deep.equal(['prepared-db']);
  });
  it('does not let another finishing request restart the runtime before the switch response', async () => {
    let finishRead, finishSwitch;
    let restarts = 0;
    const api = {
      inFlight: new Set(),
      onGuildChanged: () => {
        restarts += 1;
      },
      handle(request, response, operation) {
        if (request === 'switch') {
          operation.restart = true;
          return new Promise((resolve) => {
            finishSwitch = resolve;
          });
        }
        return new Promise((resolve) => {
          finishRead = resolve;
        });
      },
    };
    const read = XpApi.prototype.run.call(api, 'read');
    const changed = XpApi.prototype.run.call(api, 'switch');
    finishRead();
    await read;
    expect(restarts).to.equal(0);
    finishSwitch();
    await changed;
    expect(restarts).to.equal(1);
    expect(api.inFlight.size).to.equal(0);
  });
});
const random = () => randomBytes(32).toString('base64url');
const proof = () => {
  const verifier = random();
  return {
    verifier,
    attempt: random(),
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
};
const configForTest = () => ({
  ...readXpApiConfig(
    {
      XP_API_ENABLED: 'true',
      XP_API_ORIGIN: 'https://api.off-record.test',
      XP_DASHBOARD_URL: 'https://dashboard.off-record.test/',
      XP_OAUTH_CLIENT_SECRET: 'private-test-client-secret',
    },
    { applicationId: APP, guildId: GUILD },
  ),
  port: 0,
});
const normalizedMember = (userId) => ({
  userId,
  roleIds: [],
  bot: false,
  joinedAt: 0,
  displayName: '서버 회원',
  nickname: null,
  manageable: true,
});

async function login(
  auth,
  config,
  values = proof(),
  returnTo = config.dashboardUrl,
) {
  const started = await auth.begin({
    returnTo,
    ...values,
  });
  const providerState = new URL(started.redirect).searchParams.get('state');
  const completed = await auth.callback({
    state: providerState,
    code: 'discord-provider-code',
    cookieHeader: started.cookies[0].split(';')[0],
  });
  const code = new URL(completed.redirect).searchParams.get('offrecord_code');
  const token = auth.exchange({
    code,
    verifier: values.verifier,
    attempt: values.attempt,
  });
  return {
    ...token,
    ...values,
    code,
    started,
    completed,
    cookieHeader: completed.cookies
      .find((cookie) => cookie.startsWith(`${auth.sessionCookie}=`))
      .split(';')[0],
  };
}

describe('Dashboard API configuration and admission limits', () => {
  it('reports active-game conflicts and expired uncharged preparation with explicit Korean errors', () => {
    const busy = xpApiError(new XpError('GAME_IN_PROGRESS'));
    expect(busy.status).to.equal(409);
    expect(busy.body.error.message).to.equal(
      '게임은 한 번에 하나만 진행할 수 있습니다. 진행 중인 게임이 끝난 뒤 다시 실행해 주세요.',
    );
    expect(busy.body.error.message).not.to.match(/\d+초/);
    const reserved = xpApiError(new XpError('GAME_FUNDS_RESERVED'));
    expect(reserved.status).to.equal(409);
    expect(reserved.body.error.message).to.include('결과가 나올 때까지');
    expect(reserved.body.error.message).to.include(
      '다른 거래에 사용할 수 없습니다',
    );
    const timeout = xpApiError(new XpError('GAME_TIMEOUT'));
    expect(timeout.status).to.equal(504);
    expect(timeout.body.error.message).to.include(
      '경험치는 사용되지 않았습니다',
    );
  });

  it('resolves validated bot links without requiring API listener or OAuth credentials', () => {
    expect(readXpDashboardUrl({})).to.equal(
      'https://dashboard.off-record-bot.workers.dev/',
    );
    expect(
      readXpDashboardUrl({
        XP_DASHBOARD_URL: 'https://dashboard.off-record.test/dashboard',
      }),
    ).to.equal('https://dashboard.off-record.test/dashboard');
    expect(
      readXpDashboardUrl({
        XP_DASHBOARD_URL: LOCAL_DASHBOARD,
        XP_API_ALLOW_HTTP_LOCAL: 'true',
      }),
    ).to.equal(LOCAL_DASHBOARD);
    for (const url of [
      LOCAL_DASHBOARD,
      'https://user:password@dashboard.off-record.test/dashboard',
      'https://dashboard.off-record.test/dashboard?token=secret',
      'https://dashboard.off-record.test/dashboard#/admin',
      'javascript:alert(1)',
      'invalid',
    ]) {
      expect(() => readXpDashboardUrl({ XP_DASHBOARD_URL: url })).to.throw();
    }
  });

  it('requires explicit dashboard URLs, matching origins and opt-in loopback HTTP', () => {
    const dashboard = configForTest().dashboardUrl;
    const valid = {
      XP_API_ENABLED: 'true',
      XP_API_ORIGIN: 'https://api.off-record.test',
      XP_OAUTH_CLIENT_ID: APP,
      XP_GUILD_ID: GUILD,
      XP_OAUTH_CLIENT_SECRET: 'private-test-client-secret',
      XP_DASHBOARD_URL: dashboard,
      XP_DASHBOARD_ALLOWED_URLS: `${dashboard},${LOCAL_DASHBOARD},${dashboard}`,
      XP_API_ALLOWED_SITE_ORIGINS:
        'https://dashboard.off-record.test,http://localhost:3000',
      XP_API_ALLOW_HTTP_LOCAL: 'true',
    };
    const configured = readXpApiConfig(valid);
    expect(configured.dashboardUrls).to.deep.equal([
      dashboard,
      LOCAL_DASHBOARD,
    ]);
    expect(configured.dashboardUrl).to.equal(dashboard);
    expect(configured.secure).to.equal(true);
    expect(configForTest().dashboardUrls).to.deep.equal([dashboard]);
    for (const patch of [
      { XP_API_ALLOW_HTTP_LOCAL: 'false' },
      { XP_API_ALLOWED_SITE_ORIGINS: 'https://dashboard.off-record.test' },
      { XP_DASHBOARD_ALLOWED_URLS: LOCAL_DASHBOARD },
      {
        XP_DASHBOARD_ALLOWED_URLS: `${dashboard},http://remote.test/dashboard`,
      },
      { XP_DASHBOARD_ALLOWED_URLS: `${dashboard},${LOCAL_DASHBOARD}?bad=1` },
      { XP_DASHBOARD_ALLOWED_URLS: `${dashboard},${LOCAL_DASHBOARD}#bad` },
      {
        XP_DASHBOARD_ALLOWED_URLS: `${dashboard},http://user@localhost:3000/dashboard`,
      },
      { XP_DASHBOARD_ALLOWED_URLS: `${dashboard},` },
    ])
      expect(() => readXpApiConfig({ ...valid, ...patch })).to.throw();
  });

  it('disables the listener by default and rejects unsafe public configuration', () => {
    expect(readXpApiConfig({})).to.equal(null);
    const valid = {
      XP_API_ENABLED: 'true',
      XP_API_ORIGIN: 'https://api.off-record.test',
      XP_OAUTH_CLIENT_ID: APP,
      XP_GUILD_ID: GUILD,
      XP_OAUTH_CLIENT_SECRET: 'private-test-client-secret',
    };
    for (const patch of [
      { XP_API_HOST: '0.0.0.0' },
      { XP_API_HOST: '192.168.1.1' },
      { XP_API_ORIGIN: 'http://remote.test' },
      { XP_API_ORIGIN: 'https://user:password@api.test' },
      { XP_API_ORIGIN: 'https://api.test/path' },
      { XP_API_ORIGIN: 'https://api.test/#bad' },
      { XP_API_PORT: '0' },
      { XP_API_PORT: '65536' },
      { XP_API_ENABLED: 'yes' },
      { XP_OAUTH_CLIENT_SECRET: 'replace-me' },
      { XP_OAUTH_CLIENT_ID: 'not-an-id' },
      { XP_API_ALLOWED_SITE_ORIGINS: 'https://somewhere-else.test' },
    ])
      expect(() => readXpApiConfig({ ...valid, ...patch })).to.throw();
    const local = readXpApiConfig({
      ...valid,
      XP_API_ALLOW_HTTP_LOCAL: 'true',
      XP_API_ORIGIN: 'http://127.0.0.1:8080',
      XP_DASHBOARD_URL: 'http://localhost:3000/dashboard',
    });
    expect(local.secure).to.equal(false);
    expect(configForTest()).to.include({
      accessTtl: 300000,
      sessionTtl: 2592000000,
      codeTtl: 60000,
    });
  });

  it('bounds cache memory, resets expired buckets and returns retry timing', () => {
    let timestamp = 0;
    const limits = new XpApiLimits({ clock: () => timestamp, maxKeys: 2 });
    limits.consume('read', 'first', 1);
    expect(() => limits.consume('read', 'first', 1)).to.throw('RATE_LIMITED');
    limits.consume('read', 'second', 1);
    expect(() => limits.consume('read', 'third', 1)).to.throw('SERVER_BUSY');
    expect(limits.entries.size).to.equal(2);
    timestamp = 60000;
    limits.consume('read', 'third', 1);
    expect(limits.entries.size).to.be.at.most(2);
  });

  it('limits concurrent work and waiting requests and cancels abandoned waiters', async () => {
    const gate = new XpApiGate({ concurrent: 1, queued: 1 });
    const release = await gate.enter();
    const controller = new AbortController();
    const waiting = gate.enter(controller.signal).then(
      () => null,
      (error) => error.code,
    );
    expect(
      await gate.enter().then(
        () => null,
        (error) => error.code,
      ),
    ).to.equal('SERVER_BUSY');
    controller.abort();
    expect(await waiting).to.equal('REQUEST_TIMEOUT');
    expect(gate.waiters).to.have.length(0);
    release();
    const releaseAgain = await gate.enter();
    gate.close();
    releaseAgain();
    expect(gate.active).to.equal(0);
    expect(
      await gate.enter().then(
        () => null,
        (error) => error.code,
      ),
    ).to.equal('SERVER_BUSY');
  });

  it('trusts only explicit loopback tunnel forwarding and never arbitrary forwarding headers', () => {
    const config = { ...configForTest(), trustTunnel: true };
    const request = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: 'api.off-record.test',
        'cf-connecting-ip': '203.0.113.8',
        'x-forwarded-for': '198.51.100.4',
      },
    };
    expect(xpRequestIp(request, config)).to.equal('203.0.113.8');
    expect(xpRequestIp(request, { ...config, trustTunnel: false })).to.equal(
      '127.0.0.1',
    );
    expect(
      xpRequestIp(
        { ...request, socket: { remoteAddress: '192.0.2.4' } },
        config,
      ),
    ).to.equal('192.0.2.4');
    expect(
      xpRequestIp(
        { ...request, headers: { ...request.headers, host: 'wrong.test' } },
        config,
      ),
    ).to.equal('127.0.0.1');
  });
});

describe('Dashboard OAuth and browser-bound sessions', () => {
  let store;
  let auth;
  let config;
  let timestamp;
  let providerCalls;
  let membership;
  beforeEach(() => {
    store = new XpStore(':memory:');
    config = configForTest();
    timestamp = 1000000000;
    providerCalls = [];
    membership = normalizedMember(USER);
    auth = new XpAuth(store, config, {
      clock: () => timestamp,
      discord: {
        async member() {
          return membership;
        },
      },
      async fetcher(url, options) {
        providerCalls.push({ url, options });
        return Response.json(
          url.endsWith('/token')
            ? { access_token: 'private-discord-access-token' }
            : { id: USER, username: '한국어 이름', avatar: null },
        );
      },
    });
  });
  afterEach(() => store.close());

  it('rejects local login by default and permits only exact configured return URLs', async () => {
    await auth.begin({ returnTo: LOCAL_DASHBOARD, ...proof() }).then(
      () => expect.fail(),
      (error) => expect(error.code).to.equal('INVALID_LOGIN'),
    );
    config.dashboardUrls.push(LOCAL_DASHBOARD);
    for (const returnTo of [
      `${config.dashboardUrl}dashboard`,
      `${config.dashboardUrl}dashboard/`,
      `${LOCAL_DASHBOARD}dashboard`,
      'http://localhost:3001/dashboard',
      'http://127.0.0.1:3000/dashboard',
      'http://localhost:3000/other',
      `${LOCAL_DASHBOARD}?extra=1`,
      `${LOCAL_DASHBOARD}#extra`,
      'http://localhost.evil.test:3000/dashboard',
    ])
      await auth.begin({ returnTo, ...proof() }).then(
        () => expect.fail(),
        (error) => expect(error.code).to.equal('INVALID_LOGIN'),
      );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_auth_states').get()
        .n,
    ).to.equal(0);
  });

  it('returns local login, session restoration and expired restoration to the local dashboard', async () => {
    config.dashboardUrls.push(LOCAL_DASHBOARD);
    const loggedIn = await login(auth, config, proof(), LOCAL_DASHBOARD);
    const landed = new URL(loggedIn.completed.redirect);
    expect(`${landed.origin}${landed.pathname}`).to.equal(LOCAL_DASHBOARD);
    expect(loggedIn.completed.cookies.join(' ')).to.include('; Secure');
    const values = proof();
    const restored = await auth.begin({
      returnTo: LOCAL_DASHBOARD,
      ...values,
      restore: true,
      cookieHeader: loggedIn.cookieHeader,
    });
    const restoredUrl = new URL(restored.redirect);
    expect(`${restoredUrl.origin}${restoredUrl.pathname}`).to.equal(
      LOCAL_DASHBOARD,
    );
    expect(
      auth.exchange({
        code: restoredUrl.searchParams.get('offrecord_code'),
        verifier: values.verifier,
        attempt: values.attempt,
      }).accessToken,
    ).to.have.length(43);
    const expired = new URL(
      (
        await auth.begin({
          returnTo: LOCAL_DASHBOARD,
          ...proof(),
          restore: true,
        })
      ).redirect,
    );
    expect(`${expired.origin}${expired.pathname}`).to.equal(LOCAL_DASHBOARD);
    expect(expired.searchParams.get('offrecord_error')).to.equal(
      'session_expired',
    );
    const production = await login(auth, config);
    const productionUrl = new URL(production.completed.redirect);
    expect(`${productionUrl.origin}${productionUrl.pathname}`).to.equal(
      config.dashboardUrl,
    );
  });

  it('returns local cancellation locally and rejects removed or tampered stored return URLs', async () => {
    config.dashboardUrls.push(LOCAL_DASHBOARD);
    const started = await auth.begin({ returnTo: LOCAL_DASHBOARD, ...proof() });
    const callback = {
      state: new URL(started.redirect).searchParams.get('state'),
      cookieHeader: started.cookies[0].split(';')[0],
      error: 'access_denied',
    };
    const cancelled = new URL((await auth.callback(callback)).redirect);
    expect(`${cancelled.origin}${cancelled.pathname}`).to.equal(
      LOCAL_DASHBOARD,
    );
    expect(cancelled.searchParams.get('offrecord_error')).to.equal(
      'login_cancelled',
    );
    expect(providerCalls).to.have.length(0);
    for (const target of [
      LOCAL_DASHBOARD,
      'https://untrusted.test/dashboard',
    ]) {
      const pending = await auth.begin({
        returnTo: LOCAL_DASHBOARD,
        ...proof(),
      });
      store.database
        .prepare('UPDATE xp_auth_states SET return_to = ?')
        .run(target);
      config.dashboardUrls = [config.dashboardUrl];
      await auth
        .callback({
          state: new URL(pending.redirect).searchParams.get('state'),
          cookieHeader: pending.cookies[0].split(';')[0],
          code: 'code',
        })
        .then(
          () => expect.fail(),
          (error) => expect(error.code).to.equal('INVALID_LOGIN'),
        );
      expect(() =>
        auth.redirect({ offrecord_error: 'login_failed' }, target),
      ).to.throw('INVALID_LOGIN');
      config.dashboardUrls.push(LOCAL_DASHBOARD);
    }
    expect(providerCalls).to.have.length(0);
  });

  it('uses identify only, verifies state and cookie, and consumes the OAuth callback once', async () => {
    const values = proof();
    const started = await auth.begin({
      returnTo: config.dashboardUrl,
      ...values,
    });
    const url = new URL(started.redirect);
    expect(url.searchParams.get('scope')).to.equal('identify');
    expect(url.searchParams.has('client_secret')).to.equal(false);
    expect(started.cookies[0])
      .to.include('HttpOnly; SameSite=Lax')
      .and.include('; Secure');
    expect(started.cookies[0]).not.to.include('Domain=');
    const state = url.searchParams.get('state');
    try {
      await auth.callback({ state, code: 'code', cookieHeader: '' });
      expect.fail();
    } catch (error) {
      expect(error.code).to.equal('INVALID_LOGIN');
    }
    await auth.callback({
      state,
      code: 'code',
      cookieHeader: started.cookies[0].split(';')[0],
    });
    try {
      await auth.callback({
        state,
        code: 'code',
        cookieHeader: started.cookies[0].split(';')[0],
      });
      expect.fail();
    } catch (error) {
      expect(error.code).to.equal('INVALID_LOGIN');
    }
    expect(providerCalls).to.have.length(2);
  });

  it('validates the Discord callback issuer before consuming state or contacting the provider', async () => {
    const started = await auth.begin({
      returnTo: config.dashboardUrl,
      ...proof(),
    });
    const callback = {
      state: new URL(started.redirect).searchParams.get('state'),
      code: 'discord-provider-code',
      cookieHeader: started.cookies[0].split(';')[0],
    };
    for (const issuer of [
      '',
      'https://untrusted.test',
      'https://discord.com/',
      'http://discord.com',
      'https://discord.com.untrusted.test',
      'https://discord.com@untrusted.test',
    ]) {
      await auth.callback({ ...callback, issuer }).then(
        () => expect.fail('An unexpected issuer must be rejected.'),
        (error) => expect(error.code).to.equal('INVALID_LOGIN'),
      );
    }
    expect(providerCalls).to.deep.equal([]);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_auth_states').get()
        .n,
    ).to.equal(1);
    const result = await auth.callback({
      ...callback,
      issuer: 'https://discord.com',
    });
    expect(
      new URL(result.redirect).searchParams.has('offrecord_code'),
    ).to.equal(true);
    expect(providerCalls).to.have.length(2);
  });

  it('exchanges one-use codes only with the original PKCE and browser binding', async () => {
    const values = await login(auth, config);
    expect(auth.authenticate(`Bearer ${values.accessToken}`).user.id).to.equal(
      USER,
    );
    expect(() =>
      auth.exchange({
        code: values.code,
        verifier: values.verifier,
        attempt: values.attempt,
      }),
    ).to.throw('INVALID_CODE');
    const next = proof();
    const restore = await auth.begin({
      returnTo: config.dashboardUrl,
      ...next,
      restore: true,
      cookieHeader: values.cookieHeader,
    });
    const code = new URL(restore.redirect).searchParams.get('offrecord_code');
    expect(() =>
      auth.exchange({ code, verifier: random(), attempt: next.attempt }),
    ).to.throw('INVALID_CODE');
    expect(() =>
      auth.exchange({ code, verifier: next.verifier, attempt: random() }),
    ).to.throw('INVALID_CODE');
    expect(
      auth.exchange({ code, verifier: next.verifier, attempt: next.attempt })
        .expiresIn,
    ).to.equal(300);
  });

  it('never stores provider tokens, raw session cookies or raw bearer tokens', async () => {
    const values = await login(auth, config);
    const persisted = [
      'xp_auth_refresh',
      'xp_auth_sessions',
      'xp_auth_codes',
      'xp_auth_tokens',
      'xp_auth_states',
    ]
      .map((table) =>
        JSON.stringify(store.database.prepare(`SELECT * FROM ${table}`).all()),
      )
      .join('');
    expect(persisted).not.to.include('private-discord-access-token');
    expect(persisted).not.to.include(config.clientSecret);
    expect(persisted).not.to.include(values.accessToken);
    expect(persisted).not.to.include(values.refreshToken);
    expect(persisted).not.to.include(values.cookieHeader.split('=')[1]);
    expect(() => auth.authenticate(values.cookieHeader)).to.throw(
      'AUTH_REQUIRED',
    );
  });

  it('silently rotates hashed renewal credentials after access expiry without extending the session', async () => {
    const values = await login(auth, config);
    const expires = store.database
      .prepare('SELECT expires_at FROM xp_auth_sessions')
      .get().expires_at;
    timestamp += config.accessTtl;
    const result = await auth.refresh(`Bearer ${values.refreshToken}`);
    expect(result.refreshToken).not.to.equal(values.refreshToken);
    expect(result.accessToken).not.to.equal(values.accessToken);
    expect(result.expiresIn).to.equal(300);
    expect(auth.authenticate(`Bearer ${result.accessToken}`).user.id).to.equal(
      USER,
    );
    expect(
      store.database.prepare('SELECT expires_at FROM xp_auth_sessions').get()
        .expires_at,
    ).to.equal(expires);
    await auth.refresh(`Bearer ${values.refreshToken}`).then(
      () => expect.fail(),
      (error) => expect(error.code).to.equal('AUTH_EXPIRED'),
    );
    timestamp = expires - 1000;
    expect(
      (await auth.refresh(`Bearer ${result.refreshToken}`)).expiresIn,
    ).to.equal(1);
    expect(providerCalls).to.have.length(2);
  });

  it('rejects concurrent renewal reuse while leaving independent tabs usable', async () => {
    const first = await login(auth, config);
    const next = proof();
    const restored = await auth.begin({
      returnTo: config.dashboardUrl,
      ...next,
      cookieHeader: first.cookieHeader,
      restore: true,
    });
    const second = auth.exchange({
      code: new URL(restored.redirect).searchParams.get('offrecord_code'),
      verifier: next.verifier,
      attempt: next.attempt,
    });
    const results = await Promise.allSettled([
      auth.refresh(`Bearer ${first.refreshToken}`),
      auth.refresh(`Bearer ${first.refreshToken}`),
    ]);
    expect(results.map((result) => result.status).sort()).to.deep.equal([
      'fulfilled',
      'rejected',
    ]);
    expect(
      (await auth.refresh(`Bearer ${second.refreshToken}`)).accessToken,
    ).to.be.a('string');
  });

  it('never renews revoked, expired, wrong-guild, changed-policy or departed-member sessions', async () => {
    for (const reason of ['revoked', 'expired', 'guild', 'policy', 'member']) {
      membership = normalizedMember(USER);
      const values = await login(auth, config);
      if (reason === 'revoked')
        auth.revoke(
          auth.authenticate(`Bearer ${values.accessToken}`).sessionHash,
        );
      if (reason === 'expired') timestamp += config.sessionTtl;
      if (reason === 'guild')
        store.database
          .prepare('UPDATE xp_auth_sessions SET guild_id = ?')
          .run('456789012345678901');
      if (reason === 'policy')
        store.updateSettings(
          GUILD,
          'access',
          { adminRoles: {} },
          store.settings(GUILD, 'access').version,
          { userId: XP_OWNER_ID },
          timestamp,
        );
      if (reason === 'member') membership = null;
      await auth.refresh(`Bearer ${values.refreshToken}`).then(
        () => expect.fail(reason),
        (error) => expect([401, 403]).to.include(error.status),
      );
    }
  });

  it('rechecks renewal validity after the asynchronous membership lookup', async () => {
    const values = await login(auth, config);
    const session = auth.authenticate(`Bearer ${values.accessToken}`);
    auth.discord.member = async () => {
      auth.revoke(session.sessionHash);
      return membership;
    };
    await auth.refresh(`Bearer ${values.refreshToken}`).then(
      () => expect.fail(),
      (error) => expect(error.code).to.equal('AUTH_EXPIRED'),
    );
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_auth_refresh').get()
        .n,
    ).to.equal(0);
  });

  it('migrates authentication schema one without deleting existing sessions or access tokens', async () => {
    const values = await login(auth, config);
    store.database.exec(
      'DROP TABLE xp_auth_refresh; UPDATE xp_auth_schema SET version = 1',
    );
    const migrated = new XpAuth(store, config, {
      discord: auth.discord,
      clock: () => timestamp,
    });
    expect(
      migrated.authenticate(`Bearer ${values.accessToken}`).user.id,
    ).to.equal(USER);
    expect(
      store.database
        .prepare('SELECT MAX(version) AS version FROM xp_auth_schema')
        .get().version,
    ).to.equal(2);
  });

  it('refuses newer authentication schemas instead of guessing at their layout', () => {
    store.database.exec('UPDATE xp_auth_schema SET version = 99');
    expect(() => new XpAuth(store, config)).to.throw('newer');
  });

  it('does not accept an existing session for a different configured guild', async () => {
    const values = await login(auth, config);
    const second = new XpAuth(
      store,
      { ...config, guildId: '456789012345678901' },
      {
        discord: {
          async member(id) {
            return normalizedMember(id);
          },
        },
        clock: () => timestamp,
      },
    );
    expect(() => second.authenticate(`Bearer ${values.accessToken}`)).to.throw(
      'AUTH_EXPIRED',
    );
    const restored = await second.begin({
      returnTo: config.dashboardUrl,
      ...proof(),
      cookieHeader: values.cookieHeader,
      restore: true,
    });
    expect(
      new URL(restored.redirect).searchParams.get('offrecord_error'),
    ).to.equal('session_expired');
  });

  it('restores expired access tokens using a top-level host session without calling Discord OAuth again', async () => {
    const values = await login(auth, config);
    timestamp += config.accessTtl;
    expect(() => auth.authenticate(`Bearer ${values.accessToken}`)).to.throw(
      'AUTH_EXPIRED',
    );
    const next = proof();
    const restored = await auth.begin({
      returnTo: config.dashboardUrl,
      ...next,
      cookieHeader: values.cookieHeader,
      restore: true,
    });
    const code = new URL(restored.redirect).searchParams.get('offrecord_code');
    const result = auth.exchange({
      code,
      verifier: next.verifier,
      attempt: next.attempt,
    });
    expect(auth.authenticate(`Bearer ${result.accessToken}`).user.id).to.equal(
      USER,
    );
    expect(providerCalls).to.have.length(2);
    timestamp += config.sessionTtl;
    const expired = await auth.begin({
      returnTo: config.dashboardUrl,
      ...proof(),
      cookieHeader: values.cookieHeader,
      restore: true,
    });
    expect(
      new URL(expired.redirect).searchParams.get('offrecord_error'),
    ).to.equal('session_expired');
  });

  it('does not revalidate revoked bearer tokens or old codes when a policy-change session is restored', async () => {
    const values = await login(auth, config);
    const oldProof = proof();
    const old = await auth.begin({
      returnTo: config.dashboardUrl,
      ...oldProof,
      cookieHeader: values.cookieHeader,
      restore: true,
    });
    const oldCode = new URL(old.redirect).searchParams.get('offrecord_code');
    store.updateSettings(
      GUILD,
      'access',
      { adminRoles: {} },
      0,
      owner,
      timestamp,
    );
    expect(() => auth.authenticate(`Bearer ${values.accessToken}`)).to.throw(
      'AUTH_EXPIRED',
    );
    const freshProof = proof();
    const fresh = await auth.begin({
      returnTo: config.dashboardUrl,
      ...freshProof,
      cookieHeader: values.cookieHeader,
      restore: true,
    });
    const code = new URL(fresh.redirect).searchParams.get('offrecord_code');
    const result = auth.exchange({
      code,
      verifier: freshProof.verifier,
      attempt: freshProof.attempt,
    });
    expect(auth.authenticate(`Bearer ${result.accessToken}`).user.id).to.equal(
      USER,
    );
    expect(() => auth.authenticate(`Bearer ${values.accessToken}`)).to.throw(
      'AUTH_EXPIRED',
    );
    expect(() =>
      auth.exchange({
        code: oldCode,
        verifier: oldProof.verifier,
        attempt: oldProof.attempt,
      }),
    ).to.throw('INVALID_CODE');
  });

  it('revokes the server session, all bearer tokens and pending codes on logout', async () => {
    const values = await login(auth, config);
    const next = proof();
    const restored = await auth.begin({
      returnTo: config.dashboardUrl,
      ...next,
      cookieHeader: values.cookieHeader,
      restore: true,
    });
    const session = auth.authenticate(`Bearer ${values.accessToken}`);
    expect(auth.logout(session.sessionHash)).to.include('Max-Age=0');
    expect(() => auth.authenticate(`Bearer ${values.accessToken}`)).to.throw(
      'AUTH_EXPIRED',
    );
    expect(() =>
      auth.exchange({
        code: new URL(restored.redirect).searchParams.get('offrecord_code'),
        verifier: next.verifier,
        attempt: next.attempt,
      }),
    ).to.throw('INVALID_CODE');
  });

  it('rejects unknown return URLs, invalid body types, expired codes and absent members', async () => {
    try {
      await auth.begin({ returnTo: 'https://evil.test', ...proof() });
      expect.fail();
    } catch (error) {
      expect(error.code).to.equal('INVALID_LOGIN');
    }
    for (const invalid of [null, [], {}, 123, ['a'.repeat(43)]]) {
      expect(() =>
        auth.exchange({ code: invalid, verifier: random(), attempt: random() }),
      ).to.throw('INVALID_CODE');
    }
    const values = await login(auth, config);
    membership = null;
    try {
      await auth.begin({
        returnTo: config.dashboardUrl,
        ...proof(),
        cookieHeader: values.cookieHeader,
      });
      expect.fail();
    } catch (error) {
      expect(error.code).to.equal('NOT_MEMBER');
    }
    membership = normalizedMember(USER);
    const next = proof();
    const restored = await auth.begin({
      returnTo: config.dashboardUrl,
      ...next,
      cookieHeader: values.cookieHeader,
    });
    timestamp += config.codeTtl;
    expect(() =>
      auth.exchange({
        code: new URL(restored.redirect).searchParams.get('offrecord_code'),
        verifier: next.verifier,
        attempt: next.attempt,
      }),
    ).to.throw('INVALID_CODE');
  });

  it('returns an explicit cancelled-login result instead of redirecting in a loop', async () => {
    const started = await auth.begin({
      returnTo: config.dashboardUrl,
      ...proof(),
    });
    const result = await auth.callback({
      state: new URL(started.redirect).searchParams.get('state'),
      error: 'access_denied',
      cookieHeader: started.cookies[0].split(';')[0],
    });
    expect(
      new URL(result.redirect).searchParams.get('offrecord_error'),
    ).to.equal('login_cancelled');
    expect(providerCalls).to.have.length(0);
  });

  it('cleans authentication data in bounded batches without deleting financial history', async () => {
    await login(auth, config);
    store.activate(GUILD, USER, timestamp);
    store.attendance(GUILD, USER, timestamp);
    store.transaction(() => {
      const statement = store.database.prepare(`
        INSERT INTO xp_auth_states VALUES (?, 'marker', 'challenge', 'attempt', 'return', 0)
      `);
      for (let index = 0; index < 450; index += 1) statement.run(String(index));
    });
    timestamp += config.sessionTtl;
    auth.cleanup();
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_auth_refresh').get()
        .n,
    ).to.equal(0);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_auth_states').get()
        .n,
    ).to.equal(250);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_ledger').get().n,
    ).to.be.greaterThan(0);
  });
});

describe('Authenticated HTTP API', () => {
  let store;
  let running;
  let config;
  let base;
  let token;
  let refreshToken;
  let cookie;
  let identity;
  let calls;
  let membership;
  let available;
  beforeEach(async () => {
    store = new XpStore(':memory:');
    config = configForTest();
    identity = USER;
    available = true;
    membership = normalizedMember(USER);
    calls = [];
    store.activate(GUILD, USER, Date.now());
    store.activate(GUILD, XP_OWNER_ID, Date.now());
    store.database
      .prepare(
        'INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)',
      )
      .run(GUILD, USER);
    running = await startXpApi({
      store,
      config,
      isAvailable: () => available,
      discord: {
        async member(id) {
          return membership ? { ...membership, userId: id } : null;
        },
        async roles() {
          return [];
        },
      },
      economy: {
        logs: new XpLogs(store, { guildId: GUILD, discord: {} }),
        async execute(action, userId, input) {
          calls.push({ action, userId, input });
          if (action === 'settings.update') {
            return store.updateSettings(
              GUILD,
              input.section,
              input.patch,
              input.version,
              { userId, roleIds: membership.roleIds },
              Date.now(),
            );
          }
          return { action, input };
        },
      },
      async fetcher(url) {
        return Response.json(
          url.endsWith('/token')
            ? { access_token: 'provider-token' }
            : { id: identity, username: '서버 회원' },
        );
      },
    });
    base = `http://127.0.0.1:${running.address.port}`;
    const values = await login(running.api.auth, config);
    token = values.accessToken;
    refreshToken = values.refreshToken;
    cookie = values.cookieHeader;
  });
  afterEach(async () => {
    await running.close();
    store.close();
  });
  const request = (base, config, token, path, options = {}) =>
    fetch(`${base}${path}`, {
      ...options,
      headers: {
        Origin: new URL(config.dashboardUrl).origin,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
      redirect: 'manual',
    });

  it('delegates personal-role settings, channels and review independently from logs and other role management', async () => {
    const roleId = '456789012345678901';
    const path = '/api/settings/personalroles';
    expect((await request(base, config, token, path)).status).to.equal(403);
    store.updateSettings(
      GUILD,
      'access',
      {
        adminRoles: { [roleId]: ['personalroles.manage'] },
      },
      store.settings(GUILD, 'access').version,
      owner,
      Date.now(),
    );
    membership.roleIds = [roleId];
    token = (await login(running.api.auth, config)).accessToken;
    running.api.discord.channels = async () => [
      { id: roleId, name: 'channel', sendable: true },
    ];
    expect((await request(base, config, token, path)).status).to.equal(200);
    expect(
      (await request(base, config, token, '/api/channels')).status,
    ).to.equal(200);
    expect(
      (await request(base, config, token, '/api/personalroles/moves')).status,
    ).to.equal(200);
    expect(calls.at(-1).action).to.equal('personalroles.status');
    expect((await request(base, config, token, '/api/logs')).status).to.equal(
      403,
    );
    const body = { requestId: '123456789012345678', resolution: 'refund' };
    expect(
      (
        await request(base, config, token, '/api/personalroles/review', {
          method: 'POST',
          body: JSON.stringify(body),
        })
      ).status,
    ).to.equal(200);
    expect(calls.at(-1).action).to.equal('personalroles.review');
    expect(
      (
        await request(base, config, token, '/api/personalroles/review', {
          method: 'POST',
          body: JSON.stringify({
            ...body,
            resolution: 'complete',
            roleId: '123456789012345679',
          }),
        })
      ).status,
    ).to.equal(200);
    expect(calls.at(-1).input.roleId).to.equal('123456789012345679');
    expect(
      (
        await request(base, config, token, '/api/personalroles/review', {
          method: 'POST',
          body: JSON.stringify({ ...body, userId: USER }),
        })
      ).status,
    ).to.equal(400);
    expect(
      (
        await request(
          base,
          config,
          token,
          '/api/personalroles/moves?userId=other',
        )
      ).status,
    ).to.equal(400);
  });

  it('accepts only authenticated member-owned Santa starts and results and returns named personal-best rankings', async () => {
    const post = (path, body, credential = token) =>
      request(base, config, credential, path, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          ...(path === '/api/santa/results' &&
          typeof body.elapsedMs === 'number'
            ? { replay: emptySantaReplay(body.elapsedMs) }
            : {}),
        }),
      });
    expect(
      (await post('/api/santa/runs', { key: 'run', rulesVersion: 4 }, null))
        .status,
    ).to.equal(401);
    store.rememberMemberNames(GUILD, [
      { userId: USER, displayName: '서버 별명' },
    ]);
    expect(
      (await post('/api/santa/runs', { key: 'run', rulesVersion: 4 })).status,
    ).to.equal(200);
    expect(
      (
        await post('/api/santa/results?guildId=other', {
          key: 'run',
          elapsedMs: 0,
          rulesVersion: 4,
        })
      ).status,
    ).to.equal(400);
    expect(
      (
        await post('/api/santa/results', {
          key: 'run',
          elapsedMs: 0,
          rulesVersion: 4,
          userId: XP_OWNER_ID,
        })
      ).status,
    ).to.equal(400);
    expect(
      (
        await post('/api/santa/results', {
          key: 'run',
          elapsedMs: '0',
          rulesVersion: 4,
        })
      ).status,
    ).to.equal(400);
    const saved = await post('/api/santa/results', {
      key: 'run',
      elapsedMs: 0,
      rulesVersion: 4,
    });
    expect(saved.status).to.equal(200);
    expect(saved.headers.get('Cache-Control')).to.include('no-store');
    const rankings = await saved.json();
    expect(rankings.items).to.have.length(1);
    expect(rankings.own).to.deep.equal({
      userId: USER,
      displayName: '서버 별명',
      elapsedMs: 0,
      rank: 1,
    });
    expect(
      (
        await post('/api/santa/results', {
          key: 'run',
          elapsedMs: 0,
          rulesVersion: 4,
        })
      ).status,
    ).to.equal(200);
    expect(
      (
        await post('/api/santa/results', {
          key: 'run',
          elapsedMs: 1,
          rulesVersion: 4,
        })
      ).status,
    ).to.equal(409);
    membership = null;
    expect(
      (await post('/api/santa/runs', { key: 'blocked', rulesVersion: 4 }))
        .status,
    ).to.equal(403);
    expect(calls).to.deep.equal([]);
  });

  it('enforces the exact one-MiB replay body boundary without raising other API body limits', async () => {
    for (const [path, size, status] of [
      ['/api/santa/results', 1048576, 400],
      ['/api/santa/results', 1048577, 413],
      ['/api/santa/runs', 32769, 413],
    ]) {
      const body = {
        key: 'limit-test',
        elapsedMs: 0,
        rulesVersion: 4,
        replay: emptySantaReplay(0),
        padding: '',
      };
      body.padding = 'a'.repeat(size - JSON.stringify(body).length);
      const text = JSON.stringify(body);
      expect(Buffer.byteLength(text)).to.equal(size);
      const limit = path === '/api/santa/results' ? 1048576 : 32768;
      const response =
        size <= limit
          ? await request(base, config, token, path, {
              method: 'POST',
              body: text,
            })
          : await new Promise((resolve, reject) => {
              const outgoing = httpRequest(
                `${base}${path}`,
                {
                  method: 'POST',
                  headers: {
                    Origin: new URL(config.dashboardUrl).origin,
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'Content-Length': String(size),
                  },
                },
                (incoming) => {
                  incoming.resume();
                  resolve({ status: incoming.statusCode });
                },
              );
              outgoing.on('error', reject);
              outgoing.end();
            });
      expect(response.status).to.equal(status);
    }
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_runs').get().n,
    ).to.equal(0);
  });

  it('gates Santa starts and owned results until the member completes a quiz, including direct API requests', async () => {
    store.database
      .prepare('DELETE FROM xp_quiz_progress WHERE guild_id=? AND user_id=?')
      .run(GUILD, USER);
    const me = await request(base, config, token, '/api/me');
    expect((await me.json()).quizCompleted).to.equal(false);
    const post = (path, body) =>
      request(base, config, token, path, {
        method: 'POST',
        body: JSON.stringify({ ...body, rulesVersion: 4 }),
      });
    const denied = await post('/api/santa/runs', { key: 'blocked' });
    expect(denied.status).to.equal(403);
    expect((await denied.json()).error.code).to.equal('SANTA_QUIZ_REQUIRED');
    store.database
      .prepare(
        'INSERT INTO xp_santa_runs(guild_id,user_id,id,started_at,expires_at) VALUES(?,?,?,?,?)',
      )
      .run(GUILD, USER, 'old-run', Date.now(), Date.now() + 600000);
    expect(
      (await post('/api/santa/results', { key: 'old-run', elapsedMs: 0 }))
        .status,
    ).to.equal(403);
    expect(
      store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_santa_attempts')
        .get().n,
    ).to.equal(0);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_santa_bests').get()
        .n,
    ).to.equal(0);
    store.database
      .prepare(
        'INSERT INTO xp_quiz_progress(guild_id,user_id,completed) VALUES(?,?,1)',
      )
      .run(GUILD, USER);
    expect(
      (await (await request(base, config, token, '/api/me')).json())
        .quizCompleted,
    ).to.equal(true);
    expect((await post('/api/santa/runs', { key: 'allowed' })).status).to.equal(
      200,
    );
  });

  it('rejects missing and old Santa rules on starts and results before touching records', async () => {
    for (const path of ['/api/santa/runs', '/api/santa/results']) {
      for (const rules of [
        {},
        { rulesVersion: 1 },
        { rulesVersion: 2 },
        { rulesVersion: 3 },
      ]) {
        const response = await request(base, config, token, path, {
          method: 'POST',
          body: JSON.stringify({
            key: 'outdated',
            ...(path.endsWith('results') ? { elapsedMs: 0 } : {}),
            ...rules,
          }),
        });
        expect(response.status).to.equal(409);
        expect((await response.json()).error.code).to.equal(
          'SANTA_RULES_CHANGED',
        );
      }
    }
    for (const table of ['xp_santa_runs', 'xp_santa_bests']) {
      expect(
        store.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()
          .count,
      ).to.equal(0);
    }
  });

  it('returns a named first-success reward under concurrent result retries without duplicate XP, then no new reward', async () => {
    const rewardRoleId = '1583495223873376358';
    running.api.discord.roles = async () => [
      { id: rewardRoleId, name: '겨울 선물 도둑' },
    ];
    const post = (path, body) =>
      request(base, config, token, path, {
        method: 'POST',
        body: JSON.stringify({
          ...body,
          rulesVersion: 4,
          ...(path === '/api/santa/results'
            ? { replay: emptySantaReplay(body.elapsedMs) }
            : {}),
        }),
      });
    await post('/api/santa/runs', { key: 'first-reward' });
    store.database
      .prepare(
        'UPDATE xp_santa_runs SET started_at=started_at-120000 WHERE guild_id=? AND user_id=?',
      )
      .run(GUILD, USER);
    const results = await Promise.all([
      post('/api/santa/results', { key: 'first-reward', elapsedMs: 120000 }),
      post('/api/santa/results', { key: 'first-reward', elapsedMs: 120000 }),
    ]);
    for (const response of results) {
      expect(response.status).to.equal(200);
      expect((await response.json()).reward).to.deep.equal({
        state: 'awarded',
        xp: 1225,
        roleId: rewardRoleId,
        roleName: '겨울 선물 도둑',
        rolePending: true,
      });
    }
    expect(store.member(GUILD, USER).xp_milli).to.equal(1225000);
    await post('/api/santa/runs', { key: 'second-reward' });
    store.database
      .prepare(
        'UPDATE xp_santa_runs SET started_at=started_at-120000 WHERE guild_id=? AND user_id=?',
      )
      .run(GUILD, USER);
    const second = await post('/api/santa/results', {
      key: 'second-reward',
      elapsedMs: 120000,
    });
    expect(second.status).to.equal(200);
    expect((await second.json()).reward.state).to.equal('already');
    expect(store.member(GUILD, USER).xp_milli).to.equal(1225000);
  });

  it('renews through an origin-checked, uncached endpoint without accepting cookies or access tokens as renewal credentials', async () => {
    const result = await request(base, config, refreshToken, '/auth/refresh', {
      method: 'POST',
      body: '{}',
    });
    expect(result.status).to.equal(200);
    expect(result.headers.get('Cache-Control')).to.include('no-store');
    const next = await result.json();
    expect(next.refreshToken).not.to.equal(refreshToken);
    for (const [credential, headers, expected] of [
      [token, {}, 401],
      [refreshToken, {}, 401],
      [null, { Cookie: cookie }, 401],
      [next.refreshToken, { Origin: 'https://other.example.test' }, 403],
    ]) {
      expect(
        (
          await request(base, config, credential, '/auth/refresh', {
            method: 'POST',
            body: '{}',
            headers,
          })
        ).status,
      ).to.equal(expected);
    }
    expect(
      (
        await request(base, config, next.accessToken, '/auth/logout', {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).to.equal(200);
    expect(
      (
        await request(base, config, next.refreshToken, '/auth/refresh', {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).to.equal(401);
  });

  it('forwards all-in strings unchanged through authenticated gift and PVE game routes', async () => {
    for (const amount of ['올인', 'all in', 'all']) {
      for (const path of [
        '/api/gifts',
        '/api/games/slots',
        '/api/games/wheel',
      ]) {
        const body = {
          amount,
          key: `all-in-test:${calls.length}`,
          ...(path === '/api/gifts' ? { userId: XP_OWNER_ID } : {}),
        };
        const response = await request(base, config, token, path, {
          method: 'POST',
          body: JSON.stringify(body),
        });
        expect(response.status).to.equal(200);
        expect(calls.at(-1).input.amount).to.equal(amount);
        expect(calls.at(-1).userId).to.equal(USER);
      }
    }
  });

  it('authorizes searchable 100-row audit and personal ledger pages without raising order limits or auditing reads', async () => {
    expect(
      (await request(base, config, token, '/api/audit?limit=100')).status,
    ).to.equal(403);
    expect(
      (await request(base, config, token, '/api/ledger?limit=100')).status,
    ).to.equal(200);
    expect(
      (await request(base, config, token, '/api/orders?limit=100')).status,
    ).to.equal(400);
    identity = XP_OWNER_ID;
    token = (await login(running.api.auth, config)).accessToken;
    const insert = store.database.prepare(
      'INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
    );
    for (let i = 0; i < 105; i += 1)
      insert.run(
        GUILD,
        XP_OWNER_ID,
        'xp.adjust',
        JSON.stringify({ reason: '원본 기록 100%_' }),
        Date.now() + i,
      );
    insert.run('999999999999999999', XP_OWNER_ID, 'private.action', '{}', 2000);
    const count = store.database
      .prepare('SELECT COUNT(*) AS n FROM xp_audit')
      .get().n;
    const first = await request(
      base,
      config,
      token,
      '/api/audit?limit=100&action=xp.adjust&q=100%25_',
    );
    expect(first.status).to.equal(200);
    const data = await first.json();
    expect(data.items).to.have.length(100);
    expect(data.total).to.equal(105);
    expect(data.items[0].actorId).to.equal(XP_OWNER_ID);
    expect(data.items[0].details).to.deep.equal({ reason: '원본 기록 100%_' });
    expect(data.actions).not.to.include('private.action');
    const next = await request(
      base,
      config,
      token,
      `/api/audit?limit=100&action=xp.adjust&before=${data.nextCursor}`,
    );
    expect((await next.json()).items).to.have.length(5);
    expect(
      store.database.prepare('SELECT COUNT(*) AS n FROM xp_audit').get().n,
    ).to.equal(count);
  });

  it('returns exact personal ledger milli-XP balances and guild-scoped archived totals', async () => {
    const now = Date.now(),
      foreign = '999999999999999999';
    for (const guild of [GUILD, foreign]) {
      store.activate(guild, USER, now, 1);
      store.transaction(() => {
        store.applyXp(guild, USER, 12500, {
          kind: 'adjust',
          key: 'old-ledger',
          timestamp: now - 60 * 86400000,
        });
        store.applyXp(guild, USER, 1000, {
          kind: 'adjust',
          key: 'fresh-ledger',
          timestamp: now,
        });
      });
    }
    store.pruneHistory(now);
    const response = await request(base, config, token, '/api/ledger');
    expect(response.status).to.equal(200);
    const data = await response.json();
    expect(data.items).to.have.length(1);
    expect(data.items[0]).to.include({
      deltaMilli: 1000,
      balanceAfter: 14000,
      balanceAfterMilli: 14000,
    });
    expect(data.summaries).to.have.length(1);
    expect(data.summaries[0]).to.include({
      kind: 'adjust',
      count: 1,
      deltaXp: 13,
    });
  });

  it('returns the shared profile tier and representative color without treating dashboard ownership as God', async () => {
    const hidden = '555555555555555555';
    const roles = [
      { id: PROFILE_ROLES.lower, position: 0 },
      { id: PROFILE_ROLES.upper, position: 70 },
      ...PROFILE_TIER_DIVIDERS.map((id, index) => ({
        id,
        position: (index + 1) * 10,
      })),
      { id: hidden, position: 35, color: 0xffb400, name: '대표 역할' },
    ];
    const options = [];
    running.api.discord.roles = async (value) => {
      options.push(value);
      return roles;
    };
    const theme = async () => {
      const response = await request(base, config, token, '/api/me');
      expect(response.status).to.equal(200);
      return (await response.json()).profileTheme;
    };
    expect(await theme()).to.deep.equal({
      tier: 'common',
      roleColor: null,
      roleName: null,
    });
    membership.roleIds = [hidden];
    expect(await theme()).to.deep.equal({
      tier: 'epic',
      roleColor: '#ffb400',
      roleName: '대표 역할',
    });
    membership.roleIds.push(PROFILE_ROLES.admin);
    expect((await theme()).tier).to.equal('god');
    membership.roleIds = [];
    identity = XP_OWNER_ID;
    token = (await login(running.api.auth, config)).accessToken;
    expect((await theme()).tier).to.equal('common');
    expect(options.every((value) => value.cached === true)).to.equal(true);
    roles.pop();
    roles.splice(0, 1);
    expect(await theme()).to.deep.equal({ error: 'PROFILE_ROLES_MISSING' });
    expect(
      store.database
        .prepare(
          "SELECT COUNT(*) AS n FROM xp_audit WHERE json_extract(details_json,'$.code')='PROFILE_ROLES_MISSING'",
        )
        .get().n,
    ).to.equal(1);
  });

  it('filters and counts personal ledger pages without including other users, guilds or archived totals', async () => {
    const now = Date.now();
    const foreignGuild = '999999999999999999';
    store.activate(foreignGuild, USER, now);
    for (const [guild, user, count] of [
      [GUILD, USER, 107],
      [GUILD, XP_OWNER_ID, 3],
      [foreignGuild, USER, 3],
    ]) {
      store.transaction(() => {
        for (let index = 0; index < count; index += 1) {
          store.applyXp(guild, user, 1000, {
            kind: 'adjust',
            key: `ledger-filter:${index}`,
            timestamp: now + index,
          });
        }
      });
    }
    const read = async (query) => {
      const response = await request(
        base,
        config,
        token,
        `/api/ledger?${query}`,
      );
      expect(response.status).to.equal(200);
      return response.json();
    };
    const first = await read('limit=100&kind=adjust&q=adjust');
    expect(first.items).to.have.length(100);
    expect(first.total).to.equal(107);
    expect(first.kinds).to.deep.equal(['adjust']);
    const next = await read(`limit=100&kind=adjust&before=${first.nextCursor}`);
    expect(next.items).to.have.length(7);
    expect(next.total).to.equal(107);
    const ranged = await read(
      `from=${new Date(now + 10).toISOString()}&to=${new Date(now + 20).toISOString()}`,
    );
    expect(ranged.total).to.equal(11);
    expect(
      ranged.items.every(
        (item) => item.createdAt >= now + 10 && item.createdAt <= now + 20,
      ),
    ).to.equal(true);
    expect((await read('q=%25_')).total).to.equal(0);
    expect(first.items[0].details).to.include({
      kind: 'adjust',
      deltaMilli: 1000,
    });
  });

  it('rejects invalid, duplicate and foreign-user ledger filters rather than returning unfiltered records', async () => {
    for (const query of [
      'limit=101',
      'before=0',
      'kind=x%27',
      'q=x&q=y',
      'q=%01',
      'userId=123456789012345678',
      'from=2026-02-30T00:00:00Z',
      'from=invalid',
      'from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z',
    ]) {
      expect(
        (await request(base, config, token, `/api/ledger?${query}`)).status,
        query,
      ).to.equal(400);
    }
  });

  it('protects casino settings and the restriction list independently from command administrator roles', async () => {
    expect(
      (await request(base, config, token, '/api/casinobans')).status,
    ).to.equal(403);
    const adminRole = '333333333333333333';
    const commandRole = '444444444444444444';
    store.updateSettings(
      GUILD,
      'casinoban',
      { adminRoleIds: [commandRole] },
      0,
      owner,
      Date.now(),
    );
    membership.roleIds = [commandRole];
    token = (await login(running.api.auth, config)).accessToken;
    expect(
      (await request(base, config, token, '/api/settings/casinoban')).status,
    ).to.equal(403);
    expect(
      (await request(base, config, token, '/api/casinobans')).status,
    ).to.equal(403);
    expect(
      (
        await request(base, config, token, '/api/settings/casinoban', {
          method: 'PUT',
          body: JSON.stringify({ version: 1, patch: { adminRoleIds: [] } }),
        })
      ).status,
    ).to.equal(403);
    store.updateSettings(
      GUILD,
      'access',
      {
        adminRoles: { [adminRole]: ['casinoban.manage'] },
      },
      0,
      owner,
      Date.now(),
    );
    membership.roleIds = [adminRole];
    token = (await login(running.api.auth, config)).accessToken;
    const settings = await request(base, config, token, '/api/settings');
    expect((await settings.json()).sections).to.have.keys('casinoban');
    const updated = await request(
      base,
      config,
      token,
      '/api/settings/casinoban',
      {
        method: 'PUT',
        body: JSON.stringify({ version: 1, patch: { adminRoleIds: [] } }),
      },
    );
    expect(updated.status).to.equal(200);
    expect(store.settings(GUILD, 'casinoban')).to.deep.equal({
      version: 2,
      value: { adminRoleIds: [] },
    });
    const response = await request(
      base,
      config,
      token,
      `/api/casinobans?after=${USER}`,
    );
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({
      action: 'casinoban.list',
      input: { after: USER },
    });
    expect(
      (await request(base, config, token, '/api/casinobans?guildId=other'))
        .status,
    ).to.equal(400);
    expect((await request(base, config, token, '/api/jobs')).status).to.equal(
      403,
    );
  });

  it('protects level-role settings, history and sync with their own delegatable permission', async () => {
    expect(
      (await request(base, config, token, '/api/levelroles/jobs')).status,
    ).to.equal(403);
    expect(
      (await request(base, config, token, '/api/settings/levelroles')).status,
    ).to.equal(403);
    expect(
      (
        await request(base, config, token, '/api/levelroles/sync', {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).to.equal(403);
    const adminRole = '333333333333333333';
    store.updateSettings(
      GUILD,
      'access',
      { adminRoles: { [adminRole]: ['levelroles.manage'] } },
      0,
      {
        userId: XP_OWNER_ID,
        roleIds: [],
      },
      Date.now(),
    );
    membership.roleIds = [adminRole];
    token = (await login(running.api.auth, config)).accessToken;
    const settings = await request(
      base,
      config,
      token,
      '/api/settings/levelroles',
    );
    expect(settings.status).to.equal(200);
    expect((await settings.json()).value).to.deep.equal({
      enabled: false,
      rules: [],
    });
    const history = await request(
      base,
      config,
      token,
      '/api/levelroles/jobs?limit=5&before=10',
    );
    expect(history.status).to.equal(200);
    expect((await history.json()).action).to.equal('levelroles.status');
    const synced = await request(base, config, token, '/api/levelroles/sync', {
      method: 'POST',
      body: '{}',
    });
    expect(synced.status).to.equal(200);
    expect((await synced.json()).action).to.equal('levelroles.sync');
    expect((await request(base, config, token, '/api/jobs')).status).to.equal(
      403,
    );
  });

  it('validates level-role sync bodies and history cursors without invoking the worker for malformed requests', async () => {
    identity = XP_OWNER_ID;
    token = (await login(running.api.auth, config)).accessToken;
    for (const path of [
      '/api/levelroles/jobs?guildId=other',
      '/api/levelroles/jobs?before=bad',
      '/api/levelroles/jobs?limit=0',
    ]) {
      expect((await request(base, config, token, path)).status).to.equal(400);
    }
    for (const body of ['[]', '{"after":"0"}', '{"guildId":"other"}'])
      expect(
        (
          await request(base, config, token, '/api/levelroles/sync', {
            method: 'POST',
            body,
          })
        ).status,
      ).to.equal(400);
    expect(calls).to.have.length(0);
    const saved = await request(
      base,
      config,
      token,
      '/api/settings/levelroles',
      {
        method: 'PUT',
        body: JSON.stringify({
          version: 0,
          patch: { enabled: false, rules: [] },
        }),
      },
    );
    expect(saved.status).to.equal(200);
    expect(store.settings(GUILD, 'levelroles').version).to.equal(1);
    expect(
      (await request(base, config, token, '/api/levelroles/jobs')).status,
    ).to.equal(200);
  });

  it('protects every hosting surface with authenticated owner identity before reading raw bodies', async () => {
    const hosting = {
      status: sinon.stub().returns({ items: [] }),
      chunk: sinon.stub(),
      begin: sinon.stub(),
    };
    running.api.hosting = hosting;
    const root = '/api/owner/hosting';
    expect((await request(base, config, '', root)).status).to.equal(401);
    for (const [path, method] of [
      [root, 'GET'],
      [`${root}/upload-access`, 'GET'],
      [`${root}/uploads`, 'POST'],
      [`${root}/uploads/${'a'.repeat(36)}/0`, 'PUT'],
      [`${root}/backups/${'a'.repeat(32)}/download`, 'GET'],
    ]) {
      const options =
        method === 'GET'
          ? {}
          : {
              method,
              body: Buffer.alloc(32769),
              headers: { 'Content-Type': 'application/octet-stream' },
            };
      expect(
        (await request(base, config, token, path, options)).status,
      ).to.equal(403);
    }
    expect(
      hosting.status.called || hosting.chunk.called || hosting.begin.called,
    ).to.equal(false);
    identity = XP_OWNER_ID;
    token = (await login(running.api.auth, config)).accessToken;
    expect((await request(base, config, token, root)).status).to.equal(200);
    expect(hosting.status.calledOnce).to.equal(true);
    const admission = await request(
      base,
      config,
      token,
      `${root}/upload-access`,
    );
    expect(admission.status).to.equal(200);
    expect(await admission.json()).to.deep.equal({ allowed: true });
    expect(
      (await request(base, config, token, `${root}?path=/etc/private.env`))
        .status,
    ).to.equal(400);
  });

  it('accepts raw hosting chunks beyond the JSON limit only on their exact authenticated owner path', async () => {
    identity = XP_OWNER_ID;
    token = (await login(running.api.auth, config)).accessToken;
    const received = [];
    running.api.hosting = {
      chunk: (id, offset, bytes) => {
        received.push({ id, offset, bytes });
        return { received: bytes.length };
      },
    };
    const path = `/api/owner/hosting/uploads/${'a'.repeat(36)}/0`;
    const bytes = Buffer.alloc(65536, 7);
    const options = {
      method: 'PUT',
      body: bytes,
      headers: { 'Content-Type': 'application/octet-stream' },
    };
    const response = await request(base, config, token, path, options);
    expect(response.status).to.equal(200);
    expect((await response.json()).received).to.equal(bytes.length);
    expect(received[0].bytes).to.deep.equal(bytes);
    expect(
      (await request(base, config, token, `${path}?path=private.env`, options))
        .status,
    ).to.equal(400);
    expect(
      (await request(base, config, token, '/api/settings/attendance', options))
        .status,
    ).to.equal(415);
    expect(received).to.have.length(1);
  });

  it('streams authenticated no-store DB attachments without tokens or private paths in download URLs', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'offrecord-http-backup-'));
    try {
      const file = join(directory, 'snapshot.sqlite');
      store.database.prepare('VACUUM INTO ?').run(file);
      const expected = readFileSync(file);
      running.api.hosting = {
        backup: () => ({
          fd: openSync(file, 'r'),
          entry: { name: 'xp-test.sqlite', sizeBytes: expected.length },
        }),
      };
      const path = `/api/owner/hosting/backups/${'b'.repeat(32)}/download`;
      expect((await request(base, config, token, path)).status).to.equal(403);
      identity = XP_OWNER_ID;
      token = (await login(running.api.auth, config)).accessToken;
      const response = await request(base, config, token, path);
      expect(response.status).to.equal(200);
      expect(response.headers.get('Content-Type')).to.equal(
        'application/vnd.sqlite3',
      );
      expect(response.headers.get('Content-Disposition')).to.equal(
        'attachment; filename="xp-test.sqlite"',
      );
      expect(response.headers.get('Cache-Control')).to.include('no-store');
      expect(Buffer.from(await response.arrayBuffer())).to.deep.equal(expected);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects restoration during a guild change and acknowledges a claimed job before restarting', async () => {
    identity = XP_OWNER_ID;
    token = (await login(running.api.auth, config)).accessToken;
    const claim = sinon.stub().returns('prepared-id');
    const restart = sinon.stub();
    running.api.hosting = { claim };
    running.api.guildControl = { changing: true };
    running.api.onDatabaseRestore = restart;
    const options = {
      method: 'POST',
      body: JSON.stringify({ id: 'id', proof: 'proof', confirmation: '복구' }),
    };
    const path = '/api/owner/hosting/restore';
    expect((await request(base, config, token, path, options)).status).to.equal(
      409,
    );
    expect(claim.called).to.equal(false);
    running.api.guildControl.changing = false;
    const response = await request(base, config, token, path, options);
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({
      accepted: true,
      loginRequired: true,
    });
    expect(restart.calledOnceWithExactly('prepared-id')).to.equal(true);
  });

  it('never restores when its deadline expires while reading the owner confirmation body', async () => {
    identity = XP_OWNER_ID;
    token = (await login(running.api.auth, config)).accessToken;
    const claim = sinon.stub().returns('prepared-id');
    const restart = sinon.stub();
    running.api.hosting = { claim };
    running.api.onDatabaseRestore = restart;
    const input = new Readable({ read() {} });
    Object.assign(input, {
      url: '/api/owner/hosting/restore',
      method: 'POST',
      headers: {
        origin: new URL(config.dashboardUrl).origin,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '127.0.0.1' },
    });
    class ResponseStub extends EventEmitter {
      setHeader() {}
      writeHead(status) {
        this.statusCode = status;
        this.headersSent = true;
      }
      end() {
        this.writableEnded = true;
        this.writableFinished = true;
        this.emit('finish');
      }
    }
    const response = new ResponseStub();
    let expire, bodyStarted;
    const reading = new Promise((resolve) => {
      bodyStarted = resolve;
    });
    const original = globalThis.setTimeout;
    const timer = sinon
      .stub(globalThis, 'setTimeout')
      .callsFake((callback, ms, ...args) => {
        if (ms === 15000) {
          expire = callback;
          return { unref() {} };
        }
        if (ms === 8000) bodyStarted();
        return original(callback, ms, ...args);
      });
    try {
      const completed = running.api.run(input, response);
      await reading;
      expire();
      input.push(
        JSON.stringify({ id: 'id', proof: 'proof', confirmation: '복구' }),
      );
      input.push(null);
      await completed;
      expect(response.statusCode).to.equal(408);
      expect(claim.called || restart.called).to.equal(false);
    } finally {
      timer.restore();
    }
  });

  it('exposes and saves activity settings only with their delegated permission and checks versions and formula validation', async () => {
    const path = '/api/settings/activity';
    const patch = {
      voiceXp: 50,
      voiceMuteReductionPercent: 25,
      messageXp: 8,
      messageCooldownMs: 1250,
      levelFormula: { quadratic: 200 },
    };
    expect((await request(base, config, token, path)).status).to.equal(403);
    expect(
      (
        await request(base, config, token, path, {
          method: 'PUT',
          body: JSON.stringify({ version: 0, patch }),
        })
      ).status,
    ).to.equal(403);
    const hidden = await request(base, config, token, '/api/settings');
    expect((await hidden.json()).sections).not.to.have.property('activity');
    const roleId = '456789012345678901';
    store.updateSettings(
      GUILD,
      'access',
      { adminRoles: { [roleId]: ['activity.manage'] } },
      0,
      owner,
      Date.now(),
    );
    membership.roleIds = [roleId];
    expect(
      (await request(base, config, token, '/api/settings')).status,
    ).to.equal(401);
    token = (await login(running.api.auth, config)).accessToken;
    const permitted = await request(base, config, token, '/api/settings');
    const permittedBody = await permitted.json();
    expect(permitted.status, JSON.stringify(permittedBody)).to.equal(200);
    expect(permittedBody.sections.activity.value).to.include({
      voiceXp: 20,
      voiceMuteReductionPercent: 50,
      messageXp: 4,
      messageCooldownMs: 1000,
    });
    const response = await request(base, config, token, path, {
      method: 'PUT',
      body: JSON.stringify({ version: 0, patch }),
    });
    expect(response.status).to.equal(200);
    const saved = await response.json();
    expect(saved.version).to.equal(1);
    expect(saved.value.voiceMuteReductionPercent).to.equal(25);
    expect(saved.value.levelFormula).to.deep.equal({
      quadratic: 200,
      linear: 0,
      constant: -2,
      divisor: 3,
    });
    expect(
      (
        await request(base, config, token, path, {
          method: 'PUT',
          body: JSON.stringify({ version: 0, patch }),
        })
      ).status,
    ).to.equal(409);
    expect(
      (
        await request(base, config, token, path, {
          method: 'PUT',
          body: JSON.stringify({
            version: 1,
            patch: { levelFormula: { quadratic: 0 } },
          }),
        })
      ).status,
    ).to.equal(400);
    const loaded = await request(base, config, token, path);
    expect(await loaded.json()).to.deep.equal(saved);
    expect(
      (await request(base, config, token, '/api/settings/attendance')).status,
    ).to.equal(403);
    const me = await request(base, config, token, '/api/me');
    expect((await me.json()).permissions).to.include('activity.manage');
  });

  it('resolves bounded guild-scoped member names without fetching every requested Discord member', async () => {
    store.rememberMemberNames(GUILD, [
      { userId: USER, displayName: '서버 별명' },
      { userId: XP_OWNER_ID, displayName: '운영자 별명' },
    ]);
    store.rememberMemberNames('another-guild', [
      { userId: USER, displayName: '다른 서버 이름' },
    ]);
    const lookup = sinon.spy(running.api.auth.discord, 'member');
    const response = await request(
      base,
      config,
      token,
      `/api/members?ids=${USER},${XP_OWNER_ID},${USER}`,
    );
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({
      items: [
        { userId: USER, displayName: '서버 별명' },
        { userId: XP_OWNER_ID, displayName: '운영자 별명' },
      ],
    });
    expect(lookup.callCount).to.equal(1);
    expect(lookup.firstCall.args[0]).to.equal(USER);
    expect(
      (await request(base, config, null, `/api/members?ids=${USER}`)).status,
    ).to.equal(401);
  });

  it('rejects malformed and oversized name lookups while retaining unknown historical IDs internally', async () => {
    for (const query of [
      '',
      '?ids=',
      '?ids=invalid',
      `?ids=${USER}&ids=${USER}`,
      `?ids=${Array(51).fill(USER).join(',')}`,
    ]) {
      expect(
        (await request(base, config, token, `/api/members${query}`)).status,
      ).to.equal(400);
    }
    const response = await request(
      base,
      config,
      token,
      `/api/members?ids=${USER}`,
    );
    expect(await response.json()).to.deep.equal({
      items: [{ userId: USER, displayName: null }],
    });
  });

  it('decorates ranking and mutation responses without changing stored requests or executing extra economy actions', async () => {
    store.rememberMemberNames(GUILD, [
      { userId: XP_OWNER_ID, displayName: '받는 회원' },
    ]);
    const body = { userId: XP_OWNER_ID, amount: 10, key: 'name-decoration' };
    const response = await request(base, config, token, '/api/gifts', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    expect(response.status).to.equal(200);
    expect((await response.json()).input).to.deep.equal({
      ...body,
      displayName: '받는 회원',
    });
    expect(calls.at(-1).input).to.deep.equal(body);
    store.rememberMemberNames(GUILD, [
      { userId: USER, displayName: '랭킹 회원' },
    ]);
    store.message(GUILD, USER, 'named-ranking', 1);
    const rankings = await request(
      base,
      config,
      token,
      '/api/rankings?kind=xp',
    );
    expect((await rankings.json()).items[0]).to.include({
      userId: USER,
      displayName: '랭킹 회원',
    });
  });

  it('serves private no-store JSON and checks membership independently of CORS and cookies', async () => {
    const result = await request(base, config, token, '/api/me');
    expect(result.status).to.equal(200);
    expect(result.headers.get('cache-control')).to.include('no-store');
    expect(result.headers.get('referrer-policy')).to.equal('no-referrer');
    expect(result.headers.get('content-security-policy')).to.include(
      "frame-ancestors 'none'",
    );
    expect((await result.json()).permissions).to.deep.equal([]);
    const cookieOnly = await request(base, config, null, '/api/me', {
      headers: { Cookie: cookie },
    });

    it('uses cached metadata only for reads and requires fresh membership for writes', async () => {
      const lookup = sinon.spy(running.api.auth.discord, 'member');
      expect((await request(base, config, token, '/api/me')).status).to.equal(
        200,
      );
      expect(lookup.lastCall.args[1]).to.deep.equal({ cached: true });
      expect(
        (
          await request(base, config, token, '/api/gifts', {
            method: 'POST',
            body: JSON.stringify({
              userId: XP_OWNER_ID,
              amount: 1,
              key: 'fresh-membership',
            }),
          })
        ).status,
      ).to.equal(200);
      expect(lookup.lastCall.args[1]).to.deep.equal({ cached: false });
    });
    expect(cookieOnly.status).to.equal(401);
    membership = null;
    expect((await request(base, config, token, '/api/me')).status).to.equal(
      403,
    );
  });

  it('logs only safe diagnostics when an OAuth callback is rejected', async () => {
    const warning = sinon.stub(console, 'warn');
    const state = random();
    const marker = random();
    try {
      const callback = await fetch(
        `${base}/auth/callback?${new URLSearchParams({
          state,
          code: 'private-provider-code',
        })}`,
        {
          headers: {
            Cookie: `${running.api.auth.loginCookie}=${marker}`,
          },
          redirect: 'manual',
        },
      );
      expect(callback.status).to.equal(303);
      expect(
        new URL(callback.headers.get('location')).searchParams.get(
          'offrecord_error',
        ),
      ).to.equal('login_failed');
      const oauthWarnings = warning.args.filter(
        ([message]) => message === 'XP OAuth callback rejected.',
      );
      expect(oauthWarnings).to.have.length(1);
      expect(oauthWarnings[0][1]).to.deep.equal({
        code: 'INVALID_LOGIN',
        loginCookiePresent: true,
      });
      const logged = JSON.stringify(warning.args);
      for (const secret of [state, marker, 'private-provider-code'])
        expect(logged).not.to.contain(secret);
    } finally {
      warning.restore();
    }
  });

  it('supports local HTTP login and exact CORS without changing production login', async () => {
    config.dashboardUrls.push(LOCAL_DASHBOARD);
    config.allowedOrigins.push('http://localhost:3000');
    const values = proof();
    const started = await fetch(
      `${base}/auth/start?${new URLSearchParams({
        return_to: LOCAL_DASHBOARD,
        challenge: values.challenge,
        attempt: values.attempt,
      })}`,
      { redirect: 'manual' },
    );
    expect(started.status).to.equal(303);
    const callback = await fetch(
      `${base}/auth/callback?${new URLSearchParams({
        state: new URL(started.headers.get('location')).searchParams.get(
          'state',
        ),
        code: 'provider-code',
      })}`,
      {
        headers: { Cookie: started.headers.getSetCookie()[0].split(';')[0] },
        redirect: 'manual',
      },
    );
    const landed = new URL(callback.headers.get('location'));
    expect(`${landed.origin}${landed.pathname}`).to.equal(LOCAL_DASHBOARD);
    const localHeaders = { Origin: 'http://localhost:3000' };
    const exchanged = await request(base, config, null, '/auth/exchange', {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({
        code: landed.searchParams.get('offrecord_code'),
        verifier: values.verifier,
        attempt: values.attempt,
      }),
    });
    expect(exchanged.status).to.equal(200);
    expect(exchanged.headers.get('access-control-allow-origin')).to.equal(
      'http://localhost:3000',
    );
    const accessToken = (await exchanged.json()).accessToken;
    expect(
      (
        await request(base, config, accessToken, '/api/me', {
          headers: localHeaders,
        })
      ).status,
    ).to.equal(200);
    expect((await request(base, config, token, '/api/me')).status).to.equal(
      200,
    );
    for (const origin of [
      'http://localhost:3001',
      'http://localhost.evil.test:3000',
    ])
      expect(
        (
          await request(base, config, accessToken, '/api/me', {
            headers: { Origin: origin },
          })
        ).status,
      ).to.equal(403);
    const preflight = await request(base, config, null, '/auth/exchange', {
      method: 'OPTIONS',
      headers: {
        ...localHeaders,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(preflight.status).to.equal(204);
    expect(preflight.headers.get('access-control-allow-origin')).to.equal(
      'http://localhost:3000',
    );
  });

  it('routes trusted local callback cancellation and provider errors locally without leaking diagnostics', async () => {
    config.dashboardUrls.push(LOCAL_DASHBOARD);
    const warning = sinon.stub(console, 'warn');
    const errorLog = sinon.stub(console, 'error');
    const provider = sinon
      .stub(running.api.auth, 'fetcher')
      .resolves(new Response('', { status: 503 }));
    try {
      for (const cancelled of [true, false]) {
        const started = await running.api.auth.begin({
          returnTo: LOCAL_DASHBOARD,
          ...proof(),
        });
        const query = new URLSearchParams({
          state: new URL(started.redirect).searchParams.get('state'),
          ...(cancelled
            ? { error: 'access_denied' }
            : { code: 'private-provider-code' }),
        });
        const response = await fetch(`${base}/auth/callback?${query}`, {
          headers: { Cookie: started.cookies[0].split(';')[0] },
          redirect: 'manual',
        });
        expect(response.status).to.equal(303);
        const landed = new URL(response.headers.get('location'));
        expect(`${landed.origin}${landed.pathname}`).to.equal(LOCAL_DASHBOARD);
        expect(landed.searchParams.get('offrecord_error')).to.equal(
          cancelled ? 'login_cancelled' : 'login_failed',
        );
        expect(response.headers.getSetCookie().join(' ')).to.include(
          'Max-Age=0',
        );
      }
      expect(
        warning.args.filter(
          ([message]) => message === 'XP OAuth callback rejected.',
        ),
      ).to.have.length(1);
      expect(JSON.stringify([warning.args, errorLog.args])).not.to.contain(
        'private-provider-code',
      );
    } finally {
      provider.restore();
      warning.restore();
      errorLog.restore();
    }
  });

  it('completes the actual HTTP redirect and code exchange without third-party cookies', async () => {
    const values = proof();
    const query = new URLSearchParams({
      return_to: config.dashboardUrl,
      challenge: values.challenge,
      attempt: values.attempt,
    });
    const started = await fetch(`${base}/auth/start?${query}`, {
      redirect: 'manual',
    });
    expect(started.status).to.equal(303);
    const authorize = new URL(started.headers.get('location'));
    expect(authorize.origin).to.equal('https://discord.com');
    const marker = started.headers.getSetCookie()[0].split(';')[0];
    const callback = await fetch(
      `${base}/auth/callback?${new URLSearchParams({
        state: authorize.searchParams.get('state'),
        code: 'discord-provider-code',
        iss: 'https://discord.com',
      })}`,
      { headers: { Cookie: marker }, redirect: 'manual' },
    );
    expect(callback.status).to.equal(303);
    const landed = new URL(callback.headers.get('location'));
    expect(`${landed.origin}${landed.pathname}`).to.equal(config.dashboardUrl);
    const code = landed.searchParams.get('offrecord_code');
    const body = JSON.stringify({
      code,
      verifier: values.verifier,
      attempt: values.attempt,
    });
    const noOrigin = await fetch(`${base}/auth/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    expect(noOrigin.status).to.equal(403);
    const exchanged = await request(base, config, null, '/auth/exchange', {
      method: 'POST',
      body,
    });
    expect(exchanged.status).to.equal(200);
    const bearer = (await exchanged.json()).accessToken;
    expect((await request(base, config, bearer, '/api/me')).status).to.equal(
      200,
    );
    expect(
      (
        await request(base, config, null, '/auth/exchange', {
          method: 'POST',
          body,
        })
      ).status,
    ).to.equal(400);
  });

  it('rejects unexpected issuers, duplicate callback fields and unknown parameters over HTTP', async () => {
    const warning = sinon.stub(console, 'warn');
    try {
      const cases = [
        [[['iss', 'https://untrusted.test']], 'INVALID_LOGIN'],
        [[['iss', '']], 'INVALID_LOGIN'],
        [
          [
            ['iss', 'https://discord.com'],
            ['iss', 'https://discord.com'],
          ],
          'INVALID_REQUEST',
        ],
        [
          [
            ['iss', 'https://discord.com'],
            ['code', 'duplicate-provider-code'],
          ],
          'INVALID_REQUEST',
        ],
        [
          [
            ['iss', 'https://discord.com'],
            ['unknown', 'private-query-value'],
          ],
          'INVALID_REQUEST',
        ],
      ];
      for (const [fields, expected] of cases) {
        const started = await running.api.auth.begin({
          returnTo: config.dashboardUrl,
          ...proof(),
        });
        const query = new URLSearchParams({
          state: new URL(started.redirect).searchParams.get('state'),
          code: 'private-provider-code',
        });
        for (const [key, value] of fields) query.append(key, value);
        const pending = store.database
          .prepare('SELECT COUNT(*) AS n FROM xp_auth_states')
          .get().n;
        const response = await fetch(`${base}/auth/callback?${query}`, {
          headers: { Cookie: started.cookies[0].split(';')[0] },
          redirect: 'manual',
        });
        expect(response.status).to.equal(303);
        expect(
          new URL(response.headers.get('location')).searchParams.get(
            'offrecord_error',
          ),
        ).to.equal('login_failed');
        expect(warning.lastCall.args[1].code).to.equal(expected);
        expect(
          store.database
            .prepare('SELECT COUNT(*) AS n FROM xp_auth_states')
            .get().n,
        ).to.equal(pending);
      }
      const logged = JSON.stringify(warning.args);
      for (const secret of [
        'private-provider-code',
        'duplicate-provider-code',
        'private-query-value',
      ])
        expect(logged).not.to.contain(secret);
    } finally {
      warning.restore();
    }
  });

  it('rejects oversized headers before membership or domain execution', async () => {
    const result = await request(base, config, token, '/api/me', {
      headers: { 'X-Oversized': 'x'.repeat(9000) },
    });
    expect(result.status).to.equal(431);
    expect(calls).to.have.length(0);
  });

  it('permits only explicit origins and authorization preflight without credential cookies', async () => {
    const rejected = await request(base, config, token, '/api/me', {
      headers: { Origin: 'https://untrusted.test' },
    });
    expect(rejected.status).to.equal(403);
    expect(rejected.headers.get('access-control-allow-origin')).to.equal(null);
    const preflight = await request(base, config, null, '/api/me', {
      method: 'OPTIONS',
      headers: {
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    });
    expect(preflight.status).to.equal(204);
    expect(preflight.headers.get('access-control-allow-credentials')).to.equal(
      null,
    );
    expect(preflight.headers.get('access-control-allow-headers')).to.include(
      'Authorization',
    );
    const denied = await request(base, config, null, '/api/me', {
      method: 'OPTIONS',
      headers: {
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-arbitrary-header',
      },
    });
    expect(denied.status).to.equal(403);
  });

  it('enforces JSON body limits and explicit errors before executing mutations', async () => {
    for (const [body, headers, expected] of [
      ['{"key":"unfinished"', {}, 400],
      [JSON.stringify({ unexpected: 'x'.repeat(32768) }), {}, 413],
      ['{}', { 'Content-Type': 'text/plain' }, 415],
      ['{}', { 'Content-Encoding': 'gzip' }, 415],
    ]) {
      const result = await request(base, config, token, '/auth/logout', {
        method: 'POST',
        body,
        headers,
      });
      expect(result.status).to.equal(expected);
      const response = await result.json();
      expect(response.error.message).to.match(/[가-힣]/);
      expect(JSON.stringify(response)).not.to.match(
        /sqlite|stack|secret|provider-token/i,
      );
    }
    expect(calls).to.have.length(0);
  });

  it('saves large managed embeds only for delegated roles and keeps the larger cap bounded', async () => {
    const body = JSON.stringify({
      key: 'large-embed-request',
      name: '긴 공지',
      document: {
        content: '본'.repeat(2000),
        timestamp: false,
        embed: {
          description: '설'.repeat(4000),
          author: {
            name: '작'.repeat(256),
            icon_url: `https://example.com/${'가'.repeat(1900)}`,
          },
          footer: {
            text: '푸'.repeat(1744),
            icon_url: `https://example.com/${'나'.repeat(1900)}`,
          },
          image: { url: `https://example.com/${'다'.repeat(1900)}` },
        },
      },
    });
    expect(Buffer.byteLength(body)).to.be.greaterThan(32768);
    const send = () =>
      request(base, config, token, '/api/embeds/templates', {
        method: 'POST',
        body,
      });
    expect((await send()).status).to.equal(403);
    const adminRole = '333333333333333333';
    store.updateSettings(
      GUILD,
      'access',
      { adminRoles: { [adminRole]: ['embeds.manage'] } },
      0,
      owner,
      Date.now(),
    );
    membership.roleIds = [adminRole];
    token = (await login(running.api.auth, config)).accessToken;
    expect((await send()).status).to.equal(200);
    expect(
      store.database
        .prepare('SELECT COUNT(*) AS n FROM xp_embed_templates')
        .get().n,
    ).to.equal(1);
    expect(
      (
        await request(base, config, token, '/api/embeds/templates', {
          method: 'POST',
          body: JSON.stringify({ unexpected: 'x'.repeat(131072) }),
        })
      ).status,
    ).to.equal(413);
  });

  it('admits a full-size emoji upload only on the permission-gated upload route', async () => {
    const body = JSON.stringify({
      key: 'emoji-size-test',
      name: 'large_emoji',
      image: `data:image/gif;base64,${Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(262138)]).toString('base64')}`,
    });
    expect(Buffer.byteLength(body)).to.be.greaterThan(131072);
    const send = () =>
      request(base, config, token, '/api/embeds/emojis', {
        method: 'POST',
        body,
      });
    expect((await send()).status).to.equal(403);
    const adminRole = '333333333333333333';
    store.updateSettings(
      GUILD,
      'access',
      { adminRoles: { [adminRole]: ['embeds.manage'] } },
      0,
      owner,
      Date.now(),
    );
    membership.roleIds = [adminRole];
    token = (await login(running.api.auth, config)).accessToken;
    running.api.embeds.discord.emojis = async () => [];
    running.api.embeds.discord.createApplicationEmoji = async (name) => ({
      id: '777777777777777777',
      name,
      animated: true,
      source: 'application',
    });
    const response = await send();
    expect(response.status).to.equal(200);
    expect((await response.json()).source).to.equal('application');
    expect(
      (
        await request(base, config, token, '/api/embeds/emojis', {
          method: 'POST',
          body: JSON.stringify({ image: 'x'.repeat(360448) }),
        })
      ).status,
    ).to.equal(413);
  });

  it('routes versioned product removal only for authorized shop managers with an idempotency key', async () => {
    const path = '/api/products/1';
    const body = { version: 2, key: random() };
    const remove = (value = body) =>
      request(base, config, token, path, {
        method: 'DELETE',
        body: JSON.stringify(value),
      });
    expect((await remove()).status).to.equal(403);
    const adminRole = '333333333333333333';
    store.updateSettings(
      GUILD,
      'access',
      {
        adminRoles: { [adminRole]: ['shop.manage'] },
      },
      0,
      owner,
      Date.now(),
    );
    membership.roleIds = [adminRole];
    token = (await login(running.api.auth, config)).accessToken;
    expect((await remove({ version: 2 })).status).to.equal(400);
    expect((await remove({ ...body, actorId: XP_OWNER_ID })).status).to.equal(
      400,
    );
    expect((await remove()).status).to.equal(200);
    expect(calls).to.deep.equal([
      {
        action: 'products.remove',
        userId: USER,
        input: { ...body, id: '1' },
      },
    ]);
  });

  it('guards administrator actions and ignores forged actor fields', async () => {
    for (const path of [
      '/api/shop?manage=true',
      '/api/orders?manage=true',
      '/api/audit',
      '/api/jobs',
    ]) {
      expect((await request(base, config, token, path)).status).to.equal(403);
    }
    expect(
      (
        await request(base, config, token, '/api/xp/adjust', {
          method: 'POST',
          body: JSON.stringify({
            userId: XP_OWNER_ID,
            amount: 10,
            operation: 'add',
            reason: '시험',
            key: random(),
          }),
        })
      ).status,
    ).to.equal(403);
    expect(
      (
        await request(base, config, token, '/api/gifts', {
          method: 'POST',
          body: JSON.stringify({
            userId: XP_OWNER_ID,
            amount: 10,
            key: random(),
            actorId: XP_OWNER_ID,
          }),
        })
      ).status,
    ).to.equal(400);
    expect(calls).to.have.length(0);
  });

  it('routes each user financial request with the authenticated identity and original key', async () => {
    const key = random();
    const result = await request(base, config, token, '/api/gifts', {
      method: 'POST',
      body: JSON.stringify({ userId: XP_OWNER_ID, amount: 101, key }),
    });
    expect(result.status).to.equal(200);
    expect(calls[0]).to.deep.equal({
      action: 'gift.send',
      userId: USER,
      input: { userId: XP_OWNER_ID, amount: 101, key },
    });
    expect(
      (
        await request(base, config, token, '/api/games/dice', {
          method: 'POST',
          body: JSON.stringify({ amount: 10, choice: 1, key: random() }),
        })
      ).status,
    ).to.equal(200);
    expect(calls[1].input.game).to.equal('dice');
  });

  it('bounds ledger pages and prevents user-id or sorting injection', async () => {
    store.attendance(GUILD, USER, Date.now());
    store.message(GUILD, USER, 'one', Date.now());
    const result = await request(base, config, token, '/api/ledger?limit=1');
    const data = await result.json();
    expect(data.items).to.have.length(1);
    expect(data.nextCursor).to.be.a('number');
    expect(
      (await request(base, config, token, '/api/ledger?limit=101')).status,
    ).to.equal(400);
    expect(
      (await request(base, config, token, `/api/ledger?userId=${XP_OWNER_ID}`))
        .status,
    ).to.equal(400);
    expect(
      (await request(base, config, token, '/api/rankings?kind=xp%3BDROP'))
        .status,
    ).to.equal(400);
  });

  it('invalidates old access after owner changes permission policy and supports clean logout', async () => {
    identity = XP_OWNER_ID;
    const values = await login(running.api.auth, config);
    const changed = await request(
      base,
      config,
      values.accessToken,
      '/api/settings/access',
      {
        method: 'PUT',
        body: JSON.stringify({ version: 0, patch: { adminRoles: {} } }),
      },
    );
    expect(changed.status).to.equal(200);
    expect((await request(base, config, token, '/api/me')).status).to.equal(
      401,
    );
    const fresh = await login(running.api.auth, config);
    expect(
      (
        await request(base, config, fresh.accessToken, '/auth/logout', {
          method: 'POST',
          body: '{}',
        })
      ).status,
    ).to.equal(200);
    expect(
      (await request(base, config, fresh.accessToken, '/api/me')).status,
    ).to.equal(401);
  });

  it('keeps health available but rejects new economic work while tracking is suspended', async () => {
    available = false;
    const logging = sinon.stub(console, 'error');
    try {
      expect((await request(base, config, null, '/health')).status).to.equal(
        200,
      );
      const result = await request(base, config, token, '/api/me');
      expect(result.status).to.equal(503);
      expect(result.headers.get('retry-after')).to.equal('5');
      expect(calls).to.have.length(0);
    } finally {
      logging.restore();
    }
  });

  it('limits individual authenticated reads to sixty per minute', async () => {
    for (let index = 0; index < 60; index += 1) {
      expect((await request(base, config, token, '/api/me')).status).to.equal(
        200,
      );
    }
    const limited = await request(base, config, token, '/api/me');
    expect(limited.status).to.equal(429);
    expect(Number(limited.headers.get('retry-after'))).to.be.within(1, 60);
  });

  it('enforces eight active and thirty-two waiting requests under a burst', async () => {
    let release;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    let entered = 0;
    running.api.discord.member = async (id) => {
      entered += 1;
      await blocked;
      return normalizedMember(id);
    };
    const logging = sinon.stub(console, 'error');
    try {
      const responses = Array.from({ length: 48 }, () =>
        request(base, config, token, '/api/me'),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(entered).to.equal(8);
      expect(running.api.gate.active).to.equal(8);
      expect(running.api.gate.waiters).to.have.length(32);
      release();
      const settled = await Promise.all(responses);
      expect(
        settled.filter((response) => response.status === 200),
      ).to.have.length(40);
      expect(
        settled.filter((response) => response.status === 503),
      ).to.have.length(8);
      expect(running.api.gate.waiters).to.have.length(0);
    } finally {
      release();
      logging.restore();
    }
  });
});
