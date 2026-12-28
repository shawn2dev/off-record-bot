import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { XpAuth } from './xp-auth.js';
import { XpApiError, xpApiError } from './xp-api-errors.js';
import { XpError } from './xp-errors.js';
import { profileIdentity } from './xp-profile-identity.js';
import { readXpAuditAsync, recordXpDiagnostic } from './xp-audit.js';
import { HISTORY_RETENTION_MS } from './xp-history.js';
import { XpApiGate, XpApiLimits, xpRequestIp } from './xp-api-limits.js';
import {
  canManageXpSettings,
  XP_OWNER_ID,
  XP_OWNER_PERMISSIONS,
  XP_PERMISSIONS,
} from './xp-settings.js';
import { readXpApiConfig } from './xp-api-config.js';
import { ROLE_PERMISSION_CATALOG } from './xp-role-policy.js';
import { xpDataEpoch } from './xp-data-epoch.js';
import { XpManagedEmbeds } from './xp-managed-embeds.js';
import { SANTA_RULES_VERSION, XpSantaGame } from './xp-santa.js';
import { hasCompletedQuiz } from './xp-quiz.js';
import { SANTA_REPLAY_BODY_LIMIT } from './xp-santa-replay.js';
import {
  HOSTING_CHUNK_BYTES,
  hostingChunkPath,
  hostingDownloadPath,
} from './xp-hosting-protocol.js';

export { readXpApiConfig };

const BODY_LIMIT = 32768;
const settingsSections = [
  'activity',
  'attendance',
  'lifecycle',
  'access',
  'gift',
  'nickname',
  'levelroles',
  'forumrewards',
  'quiz',
  'personalroles',
  'sanctions',
  'games',
  'raffle',
  'casinoban',
  'shop',
  'rolepolicy',
  'logs',
];
const mutatingMethods = ['POST', 'PUT', 'DELETE'];
const snowflake = (value) =>
  typeof value === 'string' && /^\d{17,20}$/.test(value);

function assertBody(body, allowed, required = []) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key)) ||
    required.some((key) => !Object.hasOwn(body, key))
  )
    throw new XpApiError('INVALID_REQUEST');
}

function requireKey(body) {
  if (
    typeof body.key !== 'string' ||
    !/^[A-Za-z0-9:_-]{1,120}$/.test(body.key)
  ) {
    throw new XpApiError('INVALID_REQUEST');
  }
}

function assertQuery(url, allowed) {
  const seen = new Set();
  for (const [key] of url.searchParams) {
    if (!allowed.includes(key) || seen.has(key))
      throw new XpApiError('INVALID_REQUEST');
    seen.add(key);
  }
}

function cursor(url) {
  const raw = url.searchParams.get('before');
  if (raw === null) return null;
  if (!/^[1-9]\d{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new XpApiError('INVALID_REQUEST');
  }
  return Number(raw);
}

function pageSize(url, maximum = 50) {
  const raw = url.searchParams.get('limit');
  if (raw === null) return 50;
  if (
    !/^\d+$/.test(raw) ||
    raw.length > String(maximum).length ||
    Number(raw) < 1 ||
    Number(raw) > maximum
  ) {
    throw new XpApiError('INVALID_REQUEST');
  }
  return Number(raw);
}

function manageFlag(url) {
  const raw = url.searchParams.get('manage');
  if (raw !== null && raw !== 'true' && raw !== 'false')
    throw new XpApiError('INVALID_REQUEST');
  return raw === 'true';
}

function readJson(
  request,
  binary = false,
  limit = binary ? HOSTING_CHUNK_BYTES : BODY_LIMIT,
) {
  if (
    typeof request.headers['content-type'] !== 'string' ||
    !(
      binary
        ? /^application\/octet-stream$/i
        : /^application\/json(?:\s*;\s*charset=utf-8)?$/i
    ).test(request.headers['content-type']) ||
    (request.headers['content-encoding'] &&
      request.headers['content-encoding'] !== 'identity')
  )
    throw new XpApiError('UNSUPPORTED_MEDIA', 415);
  const declared = request.headers['content-length'];
  if (
    declared !== undefined &&
    (!/^\d+$/.test(declared) || Number(declared) > limit)
  ) {
    throw new XpApiError('BODY_TOO_LARGE', 413);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      if (error) {
        request.pause();
        reject(error);
      } else {
        resolve(value);
      }
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) finish(new XpApiError('BODY_TOO_LARGE', 413));
      else chunks.push(chunk);
    };
    const onEnd = () => {
      if (binary) {
        finish(null, Buffer.concat(chunks));
        return;
      }
      let value;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        finish(new XpApiError('INVALID_REQUEST'));
        return;
      }
      finish(null, value);
    };
    const onError = () => finish(new XpApiError('INVALID_REQUEST'));
    const onClose = () => {
      if (!settled) onError();
      request.removeListener('error', onError);
      request.removeListener('aborted', onError);
    };
    const timer = setTimeout(
      () => finish(new XpApiError('REQUEST_TIMEOUT', 408)),
      binary ? 45000 : 8000,
    );
    timer.unref();
    request.on('data', onData);
    request.once('end', onEnd);
    request.on('error', onError);
    request.once('aborted', onError);
    request.once('close', onClose);
  });
}

function permissionsFor(userId, roleIds, access) {
  if (userId === XP_OWNER_ID) return [...XP_PERMISSIONS];
  return XP_PERMISSIONS.filter(
    (permission) =>
      !XP_OWNER_PERMISSIONS.includes(permission) &&
      roleIds.some(
        (id) =>
          Object.hasOwn(access.adminRoles, id) &&
          access.adminRoles[id].includes(permission),
      ),
  );
}

export class XpApi {
  constructor({
    store,
    economy,
    discord,
    config,
    isAvailable = () => true,
    clock = Date.now,
    fetcher = fetch,
    limits,
    gate,
    guildControl,
    onGuildChanged = () => {},
    hosting,
    onDatabaseRestore,
  }) {
    this.store = store;
    this.economy = economy;
    this.discord = discord;
    this.config = config;
    this.isAvailable = isAvailable;
    this.clock = clock;
    this.auth = new XpAuth(store, config, { discord, clock, fetcher });
    this.limits = limits ?? new XpApiLimits({ clock });
    this.gate = gate ?? new XpApiGate();
    this.inFlight = new Set();
    this.closed = false;
    this.guildControl = guildControl;
    this.onGuildChanged = onGuildChanged;
    this.hosting = hosting;
    this.onDatabaseRestore = onDatabaseRestore;
    this.downloads = new Set();
    this.embeds = new XpManagedEmbeds({ store, discord, clock });
    this.santa = new XpSantaGame({ store, clock, logs: economy.logs });
  }

  available() {
    if (this.closed || !this.isAvailable())
      throw new XpApiError('TRACKING_UNAVAILABLE', 503, 5);
  }

  secureHeaders(response) {
    response.setHeader('Cache-Control', 'private, no-store, max-age=0');
    response.setHeader('Pragma', 'no-cache');
    response.setHeader('Vary', 'Origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    response.setHeader('X-Frame-Options', 'DENY');
    if (this.config.secure)
      response.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }

  send(response, status, body) {
    if (response.destroyed || response.writableEnded) return;
    const encoded = JSON.stringify(body);
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(encoded),
    });
    response.end(encoded);
  }

  redirect(response, location, cookies = []) {
    if (response.destroyed || response.writableEnded) return;
    response.writeHead(303, {
      Location: location,
      'Content-Length': '0',
      ...(cookies.length ? { 'Set-Cookie': cookies } : {}),
    });
    response.end();
  }

  checkOrigin(request, response, required) {
    const origin = request.headers.origin;
    if (origin && !this.config.allowedOrigins.includes(origin))
      throw new XpApiError('FORBIDDEN', 403);
    if (required && !origin) throw new XpApiError('FORBIDDEN', 403);
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    }
  }

  run(request, response) {
    const operation = {};
    const task = this.handle(request, response, operation);
    operation.task = task;
    this.inFlight.add(task);
    const finish = () => {
      this.inFlight.delete(task);
      if (operation.restart) this.onGuildChanged();
      if (operation.restore) this.onDatabaseRestore(operation.restore);
    };
    void task.then(finish, finish);
    return task;
  }

  async handle(request, response, operation = {}) {
    const requestId = randomUUID();
    this.secureHeaders(response);
    response.setHeader('X-Request-Id', requestId);
    let release;
    let url;
    let callbackReturnTo;
    let actorId;
    let diagnosed = false;
    let phase = 'request';
    const startedAt = Date.now();
    const diagnose = (error, status) => {
      diagnosed = true;
      recordXpDiagnostic(
        this.store,
        this.config.guildId,
        {
          source: 'api',
          receivedAt: startedAt,
          traceId: requestId,
          requestId,
          actorId,
          method: request.method,
          route: url?.pathname ?? '/',
          phase,
          elapsedMs: Date.now() - startedAt,
          httpStatus: status,
        },
        error,
      );
    };
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    const onClose = () => {
      if (!response.writableFinished) onAbort();
    };
    request.once('aborted', onAbort);
    response.once('close', onClose);
    const responseDone = new Promise((resolve) => {
      const done = () => {
        response.removeListener('finish', done);
        response.removeListener('close', done);
        resolve();
      };
      response.once('finish', done);
      response.once('close', done);
    });
    const deadline = setTimeout(
      () => {
        if (response.destroyed || response.writableFinished) return;
        if (!diagnosed) diagnose(new XpApiError('REQUEST_TIMEOUT', 408), 408);
        controller.abort();
        if (response.headersSent || response.writableEnded) {
          response.destroy();
          return;
        }
        response.setHeader('Connection', 'close');
        this.send(
          response,
          408,
          xpApiError(new XpApiError('REQUEST_TIMEOUT', 408)).body,
        );
      },
      hostingDownloadPath(request.url || '')
        ? 180000
        : hostingChunkPath(request.url || '')
          ? 60000
          : 15000,
    );
    deadline.unref();
    try {
      if (
        typeof request.url !== 'string' ||
        request.url.length > 4096 ||
        !request.url.startsWith('/') ||
        request.url.startsWith('//')
      )
        throw new XpApiError('INVALID_REQUEST');
      url = new URL(request.url, this.config.apiOrigin);
      if (url.origin !== this.config.apiOrigin || url.hash) {
        throw new XpApiError('INVALID_REQUEST');
      }
      const needsOrigin =
        url.pathname.startsWith('/api/') ||
        ['/auth/exchange', '/auth/refresh', '/auth/logout'].includes(
          url.pathname,
        );
      this.checkOrigin(request, response, needsOrigin);
      const ip = xpRequestIp(request, this.config);
      const authBucket =
        url.pathname === '/auth/start'
          ? 'login'
          : ['/auth/exchange', '/auth/refresh'].includes(url.pathname)
            ? 'exchange'
            : url.pathname === '/auth/callback'
              ? 'callback'
              : null;
      const write = mutatingMethods.includes(request.method);
      const bucket = authBucket ?? (write ? 'write' : 'read');
      this.limits.consume(
        `${bucket}:ip`,
        ip,
        authBucket ? 10 : write ? 30 : 120,
      );
      this.limits.consume(
        `${bucket}:global`,
        'all',
        authBucket ? 60 : write ? 120 : 600,
      );
      if (request.method === 'OPTIONS') {
        const headers = request.headers['access-control-request-headers'] ?? '';
        const method = request.headers['access-control-request-method'];
        if (
          !request.headers.origin ||
          !['GET', 'POST', 'PUT', 'DELETE'].includes(method) ||
          headers
            .toLowerCase()
            .split(',')
            .some(
              (header) =>
                header.trim() &&
                !['authorization', 'content-type'].includes(header.trim()),
            )
        )
          throw new XpApiError('FORBIDDEN', 403);
        response.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '300',
        });
        response.end();
        return;
      }
      if (!['GET', ...mutatingMethods].includes(request.method)) {
        throw new XpApiError('METHOD_NOT_ALLOWED', 405);
      }
      release = await this.gate.enter(controller.signal);
      if (url.pathname === '/health' && request.method === 'GET') {
        assertQuery(url, []);
        this.send(response, 200, { status: 'ok' });
        return;
      }
      this.available();
      if (
        request.method === 'GET' &&
        (request.headers['transfer-encoding'] ||
          Number(request.headers['content-length'] ?? 0) > 0)
      ) {
        throw new XpApiError('INVALID_REQUEST');
      }
      if (url.pathname === '/auth/start' && request.method === 'GET') {
        assertQuery(url, ['return_to', 'challenge', 'attempt', 'restore']);
        if (
          url.searchParams.has('restore') &&
          url.searchParams.get('restore') !== '1'
        ) {
          throw new XpApiError('INVALID_LOGIN');
        }
        const result = await this.auth.begin({
          returnTo: url.searchParams.get('return_to'),
          challenge: url.searchParams.get('challenge'),
          attempt: url.searchParams.get('attempt'),
          restore: url.searchParams.get('restore') === '1',
          cookieHeader: request.headers.cookie,
        });
        this.redirect(response, result.redirect, result.cookies);
        return;
      }
      if (url.pathname === '/auth/callback' && request.method === 'GET') {
        assertQuery(url, [
          'state',
          'code',
          'error',
          'error_description',
          'iss',
        ]);
        callbackReturnTo = this.auth.pendingLogin(
          url.searchParams.get('state'),
          request.headers.cookie,
        ).return_to;
        const result = await this.auth.callback({
          state: url.searchParams.get('state'),
          code: url.searchParams.get('code'),
          error: url.searchParams.get('error'),
          issuer: url.searchParams.get('iss'),
          cookieHeader: request.headers.cookie,
        });
        this.redirect(response, result.redirect, result.cookies);
        return;
      }
      if (url.pathname === '/auth/exchange' && request.method === 'POST') {
        const body = await readJson(request);
        assertBody(
          body,
          ['code', 'verifier', 'attempt'],
          ['code', 'verifier', 'attempt'],
        );
        this.send(response, 200, this.auth.exchange(body));
        return;
      }
      if (url.pathname === '/auth/refresh' && request.method === 'POST') {
        assertBody(await readJson(request), []);
        this.send(
          response,
          200,
          await this.auth.refresh(request.headers.authorization),
        );
        return;
      }
      phase = 'authenticate';
      const session = this.auth.authenticate(request.headers.authorization);
      actorId = session.user.id;
      this.limits.consume(
        `${write ? 'write' : 'read'}:user`,
        session.user.id,
        write ? 10 : 60,
      );
      const ownerHosting =
        url.pathname === '/api/owner/hosting' ||
        url.pathname.startsWith('/api/owner/hosting/');
      if (ownerHosting && session.user.id !== XP_OWNER_ID)
        throw new XpApiError('FORBIDDEN', 403);
      const bodyLimit =
        url.pathname === '/api/santa/results' && request.method === 'POST'
          ? SANTA_REPLAY_BODY_LIMIT
          : url.pathname === '/api/embeds/emojis' && request.method === 'POST'
            ? 360448
            : url.pathname.startsWith('/api/embeds/')
              ? 131072
              : BODY_LIMIT;
      let body =
        write && !ownerHosting
          ? await readJson(request, false, bodyLimit)
          : null;
      if (url.pathname === '/auth/logout' && request.method === 'POST') {
        assertBody(body, []);
        response.setHeader('Set-Cookie', this.auth.logout(session.sessionHash));
        this.send(response, 200, { loggedOut: true });
        return;
      }
      if (!url.pathname.startsWith('/api/'))
        throw new XpApiError('NOT_FOUND', 404);
      const member = await this.auth.requireMember(session.user.id, {
        cached: request.method === 'GET',
      });
      this.available();
      if (controller.signal.aborted)
        throw new XpApiError('REQUEST_TIMEOUT', 408);
      const stored = this.store.member(this.config.guildId, session.user.id);
      if (!stored?.active) throw new XpApiError('TRACKING_UNAVAILABLE', 503, 5);
      const actor = { userId: session.user.id, roleIds: member.roleIds };
      const access = this.store.settings(this.config.guildId, 'access').value;
      const permissions = permissionsFor(actor.userId, actor.roleIds, access);
      const context = { session, member, actor, permissions, operation };
      if (controller.signal.aborted)
        throw new XpApiError('REQUEST_TIMEOUT', 408);
      if (ownerHosting) {
        if (!this.hosting) throw new XpApiError('TRACKING_UNAVAILABLE', 503, 5);
        const download = hostingDownloadPath(url.pathname);
        if (download && request.method === 'GET') {
          assertQuery(url, []);
          const { fd, entry } = this.hosting.backup(download[1]);
          const stream = createReadStream(null, { fd });
          this.downloads.add(response);
          try {
            response.writeHead(200, {
              'Content-Type': 'application/vnd.sqlite3',
              'Content-Length': entry.sizeBytes,
              'Content-Disposition': `attachment; filename="${entry.name}"`,
            });
            await pipeline(stream, response, { signal: controller.signal });
          } finally {
            this.downloads.delete(response);
          }
          return;
        }
        const chunk = hostingChunkPath(url.pathname);
        if (chunk && request.method === 'PUT') {
          assertQuery(url, []);
          body = await readJson(request, true);
          if (controller.signal.aborted)
            throw new XpApiError('REQUEST_TIMEOUT', 408);
          this.send(
            response,
            200,
            this.hosting.chunk(chunk[1], Number(chunk[2]), body),
          );
          return;
        }
        body = write ? await readJson(request) : null;
      }
      if (
        controller.signal.aborted ||
        response.writableEnded ||
        response.destroyed
      )
        throw new XpApiError('REQUEST_TIMEOUT', 408);
      phase = 'route';
      const result = await this.route(request.method, url, body, context);
      this.send(
        response,
        200,
        this.store.withMemberNames(this.config.guildId, result),
      );
    } catch (error) {
      const result = xpApiError(error);
      if (
        !diagnosed &&
        (actorId || result.status >= 500 || url?.pathname === '/auth/callback')
      )
        diagnose(error, result.status);
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (result.retryAfter)
        response.setHeader('Retry-After', String(result.retryAfter));
      if (url?.pathname === '/auth/callback') {
        console.warn('XP OAuth callback rejected.', {
          code: result.body.error.code,
          loginCookiePresent: Boolean(
            this.auth.readCookie(request.headers.cookie, this.auth.loginCookie),
          ),
        });
        this.redirect(
          response,
          this.auth.redirect(
            { offrecord_error: 'login_failed' },
            callbackReturnTo,
          ),
          [this.auth.cookie(this.auth.loginCookie, '', 0)],
        );
      } else {
        if (
          [400, 408, 413, 415].includes(result.status) ||
          hostingChunkPath(url?.pathname || '')
        )
          response.setHeader('Connection', 'close');
        this.send(response, result.status, result.body);
      }
    } finally {
      await responseDone;
      clearTimeout(deadline);
      request.removeListener('aborted', onAbort);
      response.removeListener('close', onClose);
      release?.();
    }
  }

  async route(
    method,
    url,
    body,
    { session, member, actor, permissions, operation },
  ) {
    const { guildId } = this.config;
    const requirePermission = (permission) => {
      if (
        actor.userId !== XP_OWNER_ID &&
        (XP_OWNER_PERMISSIONS.includes(permission) ||
          !permissions.includes(permission))
      ) {
        throw new XpApiError('FORBIDDEN', 403);
      }
    };
    const execute = (action, input = {}) =>
      this.economy.execute(action, actor.userId, input);
    const path = url.pathname;
    const replay = /^\/api\/santa\/replays\/([a-f0-9]{32})$/.exec(path);
    if (replay) {
      requirePermission('quiz.manage');
      assertQuery(url, []);
      if (method !== 'GET') throw new XpApiError('METHOD_NOT_ALLOWED', 405);
      return this.santa.replay(guildId, replay[1]);
    }
    if (path === '/api/santa/runs' || path === '/api/santa/results') {
      assertQuery(url, []);
      if (method !== 'POST') throw new XpApiError('METHOD_NOT_ALLOWED', 405);
      const finish = path === '/api/santa/results';
      assertBody(
        body,
        finish
          ? ['key', 'elapsedMs', 'rulesVersion', 'replay']
          : ['key', 'rulesVersion'],
        finish ? ['key', 'elapsedMs'] : ['key'],
      );
      if (body.rulesVersion !== SANTA_RULES_VERSION) {
        throw new XpApiError('SANTA_RULES_CHANGED', 409);
      }
      requireKey(body);
      const result = finish
        ? this.santa.finish(
            guildId,
            actor.userId,
            body.key,
            body.elapsedMs,
            body.replay,
          )
        : this.santa.start(guildId, actor.userId, body.key);
      if (result.reward?.state === 'awarded') {
        const roles = await this.discord.roles({ cached: true });
        const role = roles.find((item) => item.id === result.reward.roleId);
        if (!role) throw new XpApiError('SANTA_ROLE_UNAVAILABLE', 503);
        result.reward.roleName = role.name;
      }
      return result;
    }
    if (path.startsWith('/api/embeds/')) {
      requirePermission('embeds.manage');
      return this.embeds.route(guildId, actor.userId, method, url, body);
    }
    if (
      path === '/api/owner/hosting' ||
      path.startsWith('/api/owner/hosting/')
    ) {
      if (actor.userId !== XP_OWNER_ID) throw new XpApiError('FORBIDDEN', 403);
      if (!this.hosting) throw new XpApiError('TRACKING_UNAVAILABLE', 503, 5);
      if (path === '/api/owner/hosting' && method === 'GET') {
        assertQuery(url, ['offset']);
        const raw = url.searchParams.get('offset') ?? '0';
        if (!/^\d{1,6}$/.test(raw)) throw new XpApiError('INVALID_REQUEST');
        return this.hosting.status(Number(raw));
      }
      assertQuery(url, []);
      if (path === '/api/owner/hosting/upload-access' && method === 'GET')
        return { allowed: true };
      if (path === '/api/owner/hosting/uploads' && method === 'POST') {
        assertBody(body, ['size'], ['size']);
        return this.hosting.begin(body.size);
      }
      if (path === '/api/owner/hosting/job' && method === 'GET') {
        this.hosting.expire();
        return { job: this.hosting.publicJob() };
      }
      if (path === '/api/owner/hosting/prepare' && method === 'POST') {
        assertBody(body, ['backupId'], ['backupId']);
        return this.hosting.prepareBackup(body.backupId);
      }
      if (path === '/api/owner/hosting/validate' && method === 'POST') {
        assertBody(body, ['id'], ['id']);
        return this.hosting.validate(body.id);
      }
      if (path === '/api/owner/hosting/job' && method === 'DELETE') {
        assertBody(body, []);
        return this.hosting.cancel();
      }
      if (path === '/api/owner/hosting/restore' && method === 'POST') {
        assertBody(
          body,
          ['id', 'proof', 'confirmation'],
          ['id', 'proof', 'confirmation'],
        );
        if (
          this.guildControl?.changing ||
          this.economy.botControl?.changing ||
          !operation
        )
          throw new XpApiError('HOST_BUSY', 409);
        if (typeof this.onDatabaseRestore !== 'function')
          throw new XpApiError('TRACKING_UNAVAILABLE', 503, 5);
        operation.restore = this.hosting.claim(body);
        return { accepted: true, loginRequired: true };
      }
      throw new XpApiError('NOT_FOUND', 404);
    }
    if (path === '/api/owner/bot') {
      if (actor.userId !== XP_OWNER_ID) throw new XpApiError('FORBIDDEN', 403);
      assertQuery(url, []);
      if (method === 'GET') return this.economy.botControl.status();
      if (method === 'POST') {
        if (this.hosting?.busy || this.guildControl?.changing)
          throw new XpApiError('HOST_BUSY', 409);
        assertBody(body, ['paused', 'version'], ['paused', 'version']);
        return this.economy.botControl.change(actor.userId, body);
      }
      throw new XpApiError('METHOD_NOT_ALLOWED', 405);
    }
    if (path === '/api/owner/guild' || path === '/api/owner/guild/preview') {
      if (actor.userId !== XP_OWNER_ID) throw new XpApiError('FORBIDDEN', 403);
      if (!this.guildControl)
        throw new XpApiError('TRACKING_UNAVAILABLE', 503, 5);
      assertQuery(url, []);
      if (method === 'GET' && path === '/api/owner/guild')
        return this.guildControl.status(actor.userId);
      if (method === 'POST' && path.endsWith('/preview')) {
        assertBody(body, ['guildId'], ['guildId']);
        return this.guildControl.preview(actor.userId, body);
      }
      if (method === 'POST' && path === '/api/owner/guild') {
        if (this.hosting?.busy) throw new XpApiError('HOST_BUSY', 409);
        if (this.economy.botControl?.changing)
          throw new XpApiError('BOT_PAUSE_BUSY', 409);
        this.store.assertXpActive(guildId, '');
        assertBody(body, ['guildId', 'version'], ['guildId', 'version']);
        const result = await this.guildControl.change(actor.userId, body, () =>
          Promise.allSettled(
            [...this.inFlight].filter((task) => task !== operation?.task),
          ),
        );
        operation.restart = true;
        return result;
      }
      throw new XpApiError('METHOD_NOT_ALLOWED', 405);
    }
    if (method === 'GET') {
      if (path === '/api/bot') {
        assertQuery(url, []);
        return this.economy.botControl.status();
      }
      if (path === '/api/owner/role-policy') {
        assertQuery(url, []);
        requirePermission('rolepolicy.manage');
        return {
          ...this.store.settings(guildId, 'rolepolicy'),
          catalog: ROLE_PERMISSION_CATALOG,
        };
      }
      if (path === '/api/me') {
        assertQuery(url, []);
        let profileTheme;
        const roles = await this.discord.roles({ cached: true });
        try {
          const identity = profileIdentity(member, roles);
          const color = identity.representative?.color;
          profileTheme = {
            tier: identity.tier,
            roleColor: color ? `#${color.toString(16).padStart(6, '0')}` : null,
            roleName: identity.representative?.name ?? null,
          };
        } catch (error) {
          if (
            !(error instanceof XpError) ||
            !['PROFILE_ROLES_MISSING', 'PROFILE_TIERS_MISSING'].includes(
              error.code,
            )
          )
            throw error;
          recordXpDiagnostic(
            this.store,
            guildId,
            {
              source: 'api',
              level: 'warning',
              actorId: actor.userId,
              route: path,
              phase: 'profile.theme',
            },
            error,
          );
          profileTheme = { error: error.code };
        }
        return {
          guildId,
          quizCompleted: hasCompletedQuiz(this.store, guildId, actor.userId),
          dataEpoch: xpDataEpoch(this.store.database, guildId)?.epoch ?? null,
          user: {
            ...session.user,
            displayName: member.displayName ?? session.user.displayName,
          },
          owner: actor.userId === XP_OWNER_ID,
          bot: this.store.botStatus(guildId),
          permissions,
          permissionCatalog: XP_PERMISSIONS.filter(
            (permission) => permission !== 'raffle.execute',
          ),
          profile: this.store.profile(guildId, actor.userId),
          profileTheme,
          attendance: this.store.attendanceProfile(
            guildId,
            actor.userId,
            this.clock(),
          ),
        };
      }
      if (path === '/api/games/records') {
        assertQuery(url, []);
        return execute('game.records');
      }
      if (path === '/api/rankings') {
        assertQuery(url, ['kind']);
        const timestamp = this.clock();
        const kind = url.searchParams.get('kind') ?? 'xp';
        if (!['xp', 'total', 'streak'].includes(kind))
          throw new XpApiError('INVALID_REQUEST');
        return kind === 'xp'
          ? {
              items: this.store.leaderboard(guildId),
              own: this.store.profile(guildId, actor.userId),
            }
          : {
              items: this.store.attendanceLeaderboard(guildId, kind, timestamp),
              own: this.store.attendanceProfile(
                guildId,
                actor.userId,
                timestamp,
              ),
            };
      }
      if (path === '/api/members') {
        assertQuery(url, ['ids']);
        const ids = (url.searchParams.get('ids') ?? '').split(',');
        if (ids.length > 50 || ids.some((id) => !snowflake(id)))
          throw new XpApiError('INVALID_REQUEST');
        const names = this.store.memberNames(guildId, ids);
        return {
          items: [...new Set(ids)].map((userId) => ({
            userId,
            displayName: names[userId] ?? null,
          })),
        };
      }
      if (path === '/api/settings') {
        assertQuery(url, []);
        const sections = {};
        for (const section of settingsSections) {
          if (
            canManageXpSettings(
              actor.userId,
              actor.roleIds,
              this.store.settings(guildId, 'access').value,
              section,
            )
          ) {
            sections[section] = this.store.settings(guildId, section);
          }
        }
        return { sections };
      }
      const setting = /^\/api\/settings\/([a-z]+)$/.exec(path);
      if (setting) {
        assertQuery(url, []);
        if (
          !settingsSections.includes(setting[1]) ||
          !canManageXpSettings(
            actor.userId,
            actor.roleIds,
            this.store.settings(guildId, 'access').value,
            setting[1],
          )
        ) {
          throw new XpApiError('FORBIDDEN', 403);
        }
        return this.store.settings(guildId, setting[1]);
      }
      if (path === '/api/channels') {
        assertQuery(url, []);
        if (!permissions.includes('personalroles.manage'))
          requirePermission('logs.manage');
        return { items: await this.discord.channels({ cached: true }) };
      }
      if (path === '/api/personalroles/moves') {
        assertQuery(url, []);
        requirePermission('personalroles.manage');
        return execute('personalroles.status');
      }
      if (path === '/api/sanctions') {
        requirePermission('sanctions.manage');
        assertQuery(url, ['count', 'userId', 'limit']);
        const count = url.searchParams.get('count');
        if (count !== null && !/^(0|[1-9]\d{0,6})$/.test(count))
          throw new XpApiError('INVALID_REQUEST');
        return execute('sanctions.list', {
          count: count === null ? null : Number(count),
          userId: url.searchParams.get('userId'),
          limit: pageSize(url),
        });
      }
      if (path === '/api/sanctions/history') {
        requirePermission('sanctions.manage');
        assertQuery(url, ['before', 'limit', 'userId']);
        return execute('sanctions.history', {
          before: cursor(url),
          limit: pageSize(url),
          userId: url.searchParams.get('userId'),
        });
      }
      if (path === '/api/forums') {
        assertQuery(url, []);
        requirePermission('forumrewards.manage');
        return { items: await this.discord.forums() };
      }
      if (path === '/api/forumrewards/status') {
        assertQuery(url, []);
        requirePermission('forumrewards.manage');
        return this.economy.forum.status();
      }
      if (path === '/api/logs') {
        assertQuery(url, []);
        requirePermission('logs.manage');
        return { items: this.economy.logs.status() };
      }
      if (path === '/api/roles') {
        assertQuery(url, ['after']);
        if (!permissions.length) throw new XpApiError('FORBIDDEN', 403);
        const after = url.searchParams.get('after');
        if (after !== null && !snowflake(after))
          throw new XpApiError('INVALID_REQUEST');
        const roles = (await this.discord.roles({ cached: true }))
          .filter((role) => after === null || role.id > after)
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const productRoles = new Set(
          this.store.database
            .prepare(
              'SELECT DISTINCT role_id FROM xp_products WHERE guild_id = ?',
            )
            .all(guildId)
            .map((product) => product.role_id),
        );
        const items = roles.slice(0, 50).map((role) => ({
          ...role,
          productRegistered: productRoles.has(role.id),
        }));
        return {
          items,
          nextCursor: roles.length > 50 ? items.at(-1).id : null,
        };
      }
      if (path === '/api/shop') {
        assertQuery(url, ['manage', 'after', 'productId', 'categoryId']);
        const manage = manageFlag(url);
        if (manage) requirePermission('shop.manage');
        return execute('shop.list', {
          manage,
          after: url.searchParams.get('after'),
          productId: url.searchParams.get('productId'),
          categoryId: url.searchParams.get('categoryId'),
        });
      }
      if (path === '/api/orders') {
        assertQuery(url, ['manage', 'before', 'limit']);
        const manage = manageFlag(url);
        if (manage) requirePermission('orders.manage');
        return execute('orders.list', {
          manage,
          before: cursor(url),
          limit: pageSize(url),
        });
      }
      if (path === '/api/jobs') {
        assertQuery(url, ['before', 'limit']);
        requirePermission('nickname.manage');
        return execute('nickname.status', {
          before: cursor(url),
          limit: pageSize(url),
        });
      }
      if (path === '/api/levelroles/jobs') {
        assertQuery(url, ['before', 'limit']);
        requirePermission('levelroles.manage');
        return execute('levelroles.status', {
          before: cursor(url),
          limit: pageSize(url),
        });
      }
      if (path === '/api/casinobans') {
        assertQuery(url, ['after']);
        requirePermission('casinoban.manage');
        return execute('casinoban.list', {
          after: url.searchParams.get('after'),
        });
      }
      if (path === '/api/admin/summary') {
        assertQuery(url, []);
        if (!permissions.length) throw new XpApiError('FORBIDDEN', 403);
        return execute('admin.summary');
      }
      if (path === '/api/quiz/rewards') {
        assertQuery(url, [
          'before',
          'limit',
          'kind',
          'q',
          'from',
          'to',
          'rewarded',
        ]);
        requirePermission('quiz.manage');
        return this.economy.quiz.rewards({
          before: cursor(url),
          limit: pageSize(url),
          kind: url.searchParams.get('kind'),
          q: url.searchParams.get('q') ?? '',
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          rewarded: url.searchParams.get('rewarded'),
        });
      }
      if (path === '/api/audit') {
        requirePermission('audit.view');
        const auditUrl = new URL(url);
        if (!auditUrl.searchParams.has('from'))
          auditUrl.searchParams.set(
            'from',
            new Date(this.clock() - HISTORY_RETENTION_MS).toISOString(),
          );
        return readXpAuditAsync(this.store, guildId, auditUrl);
      }
      if (path === '/api/ledger') {
        assertQuery(url, ['before', 'limit', 'q', 'kind', 'from', 'to']);
        const before = cursor(url);
        const limit = pageSize(url, 100);
        const filters = ['guild_id = ?', 'user_id = ?'];
        const params = [guildId, actor.userId];
        const kind = url.searchParams.get('kind');
        if (kind !== null) {
          if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(kind))
            throw new XpApiError('INVALID_REQUEST');
          filters.push('kind = ?');
          params.push(kind);
        }
        const dates = {};
        for (const key of ['from', 'to']) {
          const raw = url.searchParams.get(key);
          if (raw === null) continue;
          if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(raw))
            throw new XpApiError('INVALID_REQUEST');
          dates[key] = Date.parse(raw);
          if (
            !Number.isFinite(dates[key]) ||
            new Date(dates[key]).toISOString() !==
              raw.replace(/Z$/, raw.includes('.') ? 'Z' : '.000Z')
          )
            throw new XpApiError('INVALID_REQUEST');
          filters.push(`created_at ${key === 'from' ? '>=' : '<='} ?`);
          params.push(dates[key]);
        }
        if (dates.from > dates.to) throw new XpApiError('INVALID_REQUEST');
        const q = url.searchParams.get('q')?.trim() ?? '';
        if (
          q.length > 200 ||
          [...q].some((character) => character.charCodeAt(0) < 32)
        )
          throw new XpApiError('INVALID_REQUEST');
        if (q) {
          filters.push(
            '(instr(lower(CAST(id AS TEXT)),lower(?)) OR instr(lower(kind),lower(?)) OR instr(CAST(delta_milli/1000.0 AS TEXT),?) OR instr(lower(request_json),lower(?)))',
          );
          params.push(q, q, q, q);
        }
        const where = filters.join(' AND ');
        const range = before === null ? '' : 'AND id < ?';
        const rows = this.store.database
          .prepare(
            `
          SELECT id, kind, delta_milli AS deltaMilli, balance_after AS balanceAfter,
            balance_after AS balanceAfterMilli,
            reset_version AS resetVersion, request_json AS details, created_at AS createdAt FROM xp_ledger
          WHERE ${where} ${range}
          ORDER BY id DESC LIMIT ?
        `,
          )
          .all(...params, ...(before === null ? [] : [before]), limit + 1);
        const items = rows
          .slice(0, limit)
          .map((row) => ({ ...row, details: JSON.parse(row.details) }));
        return {
          items,
          total: this.store.database
            .prepare(`SELECT COUNT(*) AS n FROM xp_ledger WHERE ${where}`)
            .get(...params).n,
          kinds: this.store.database
            .prepare(
              'SELECT DISTINCT kind FROM xp_ledger WHERE guild_id=? AND user_id=? ORDER BY kind',
            )
            .all(guildId, actor.userId)
            .map((row) => row.kind),
          nextCursor: rows.length > limit ? items.at(-1).id : null,
          summaries: this.store.database
            .prepare(
              'SELECT month,kind,transaction_count AS count,delta_milli/1000.0 AS deltaXp FROM xp_ledger_summary WHERE guild_id=? AND user_id=? ORDER BY month DESC,kind',
            )
            .all(guildId, actor.userId),
        };
      }
    }
    if (method === 'PUT') {
      const setting = /^\/api\/settings\/([a-z]+)$/.exec(path);
      if (setting) {
        assertQuery(url, []);
        assertBody(
          body,
          [
            'version',
            'patch',
            ...(setting[1] === 'sanctions' ? ['applyExisting'] : []),
          ],
          ['version', 'patch'],
        );
        if (!settingsSections.includes(setting[1]))
          throw new XpApiError('NOT_FOUND', 404);
        return execute('settings.update', { section: setting[1], ...body });
      }
      const product = /^\/api\/products\/([A-Za-z0-9_-]{1,80})$/.exec(path);
      if (product) {
        requirePermission('shop.manage');
        assertQuery(url, []);
        assertBody(
          body,
          ['version', 'product', 'key'],
          ['version', 'product', 'key'],
        );
        requireKey(body);
        return execute('products.save', { ...body, id: product[1] });
      }
    }
    if (method === 'DELETE') {
      const product = /^\/api\/products\/([A-Za-z0-9_-]{1,80})$/.exec(path);
      if (product) {
        requirePermission('shop.manage');
        assertQuery(url, []);
        assertBody(body, ['version', 'key'], ['version', 'key']);
        requireKey(body);
        return execute('products.remove', { ...body, id: product[1] });
      }
    }
    if (method === 'POST') {
      assertQuery(url, []);
      if (path === '/api/sanctions/retry') {
        requirePermission('sanctions.manage');
        assertBody(body, ['id'], ['id']);
        return execute('sanctions.retry', body);
      }
      if (path === '/api/personalroles/review') {
        requirePermission('personalroles.manage');
        assertBody(
          body,
          ['requestId', 'resolution', 'roleId'],
          ['requestId', 'resolution'],
        );
        return execute('personalroles.review', body);
      }
      if (path === '/api/products/reorder') {
        requirePermission('shop.manage');
        assertBody(body, ['items', 'key'], ['items', 'key']);
        requireKey(body);
        return execute('products.reorder', body);
      }
      if (path === '/api/products') {
        requirePermission('shop.manage');
        assertBody(
          body,
          ['product', 'version', 'key'],
          ['product', 'version', 'key'],
        );
        requireKey(body);
        return execute('products.save', body);
      }
      if (path === '/api/purchases') {
        assertBody(
          body,
          ['productId', 'version', 'key'],
          ['productId', 'version', 'key'],
        );
        requireKey(body);
        return execute('purchase', body);
      }
      const order = /^\/api\/orders\/([A-Za-z0-9_-]{1,80})\/action$/.exec(path);
      if (order) {
        requirePermission('orders.manage');
        assertBody(body, ['action', 'key'], ['action', 'key']);
        requireKey(body);
        const id = /^\d+$/.test(order[1]) ? Number(order[1]) : order[1];
        return execute('order.review', { ...body, id });
      }
      if (path === '/api/xp/adjust') {
        requirePermission('xp.adjust');
        assertBody(
          body,
          ['userId', 'amount', 'operation', 'reason', 'key'],
          ['userId', 'amount', 'operation', 'reason', 'key'],
        );
        if (!snowflake(body.userId)) throw new XpApiError('INVALID_REQUEST');
        requireKey(body);
        return execute('xp.adjust', body);
      }
      if (
        path === '/api/xp/adjust/role/preview' ||
        path === '/api/xp/adjust/role'
      ) {
        requirePermission('xp.adjust');
        const preview = path.endsWith('/preview');
        const fields = ['roleId', 'amount', 'operation', 'reason'];
        if (!preview) fields.push('targetHash', 'key');
        assertBody(body, fields, fields);
        if (!snowflake(body.roleId)) throw new XpApiError('INVALID_REQUEST');
        if (!preview) requireKey(body);
        return execute(
          preview ? 'xp.adjustRole.preview' : 'xp.adjustRole',
          body,
        );
      }
      if (path === '/api/gifts') {
        assertBody(
          body,
          ['userId', 'amount', 'key'],
          ['userId', 'amount', 'key'],
        );
        if (!snowflake(body.userId)) throw new XpApiError('INVALID_REQUEST');
        requireKey(body);
        return execute('gift.send', body);
      }
      const game = /^\/api\/games\/(slots|wheel|oddEven|dice)$/.exec(path);
      if (game) {
        assertBody(body, ['amount', 'choice', 'key'], ['amount', 'key']);
        requireKey(body);
        return execute('game.play', { ...body, game: game[1] });
      }
      if (path === '/api/jobs/sync') {
        requirePermission('nickname.manage');
        assertBody(body, ['after']);
        return execute('nickname.sync', body);
      }
      if (path === '/api/levelroles/sync') {
        requirePermission('levelroles.manage');
        assertBody(body, []);
        return execute('levelroles.sync', body);
      }
    }
    throw new XpApiError('NOT_FOUND', 404);
  }

  async close() {
    this.closed = true;
    await this.embeds.close();
    this.gate.close();
    for (const response of this.downloads) response.destroy();
    await Promise.allSettled([...this.inFlight]);
    await this.hosting?.job?.validation;
  }
}

export async function startXpApi(options) {
  const api = new XpApi(options);
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 10000,
      requestTimeout: 60000,
      keepAliveTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    (request, response) => {
      void api.run(request, response).catch((error) => {
        recordXpDiagnostic(
          api.store,
          api.config.guildId,
          {
            source: 'api',
            code: 'API_TRANSPORT_FAILED',
            level: 'error',
            phase: 'transport',
          },
          error,
        );
        response.destroy();
      });
    },
  );
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 128;
  server.on('clientError', (error, socket) => {
    if (!socket.writable) return;
    const status = error.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
    socket.end(
      `HTTP/1.1 ${status} Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.config.port, options.config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  server.on('error', (error) =>
    recordXpDiagnostic(
      api.store,
      api.config.guildId,
      {
        source: 'api',
        code: 'API_LISTENER_FAILED',
        level: 'error',
        phase: 'listener',
      },
      error,
    ),
  );
  api.embeds.start(
    () => api.config.guildId,
    () => !api.closed && api.isAvailable(),
  );
  const timer = setInterval(() => {
    try {
      api.auth.cleanup();
      api.limits.cleanup();
      api.hosting?.cleanup();
      api.santa.cleanup();
    } catch (error) {
      recordXpDiagnostic(
        api.store,
        api.config.guildId,
        {
          source: 'api',
          code: 'API_CLEANUP_FAILED',
          level: 'error',
          phase: 'cleanup',
        },
        error,
      );
    }
  }, 60000);
  timer.unref();
  return {
    api,
    address: server.address(),
    async close() {
      clearInterval(timer);
      const closed = new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeIdleConnections();
      await api.close();
      await closed;
    },
  };
}
