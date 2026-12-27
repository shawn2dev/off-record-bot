import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from 'node:worker_threads';
import { XpError } from './xp-errors.js';
import { XpApiError } from './xp-api-errors.js';

export const XP_DIAGNOSTIC_SOURCES = Object.freeze([
  'interaction',
  'api',
  'gateway',
  'game',
  'pvp',
  'nickname',
  'levelrole',
  'order',
  'raffle',
  'log',
  'forum',
  'quiz',
  'personalroles',
  'sanctions',
  'moves',
  'runtime',
]);
const levels = ['info', 'notice', 'warning', 'error'];
const operational = new Set([
  'UNAVAILABLE',
  'DISCORD_UNAVAILABLE',
  'GUILD_UNAVAILABLE',
  'MEMBER_ROLES_UNAVAILABLE',
  'GAME_IMAGE_PERMISSION',
  'GAME_TABLE_IMAGE_PERMISSION',
  'GAME_TABLE_EMBED_PERMISSION',
  'GAME_TIMEOUT',
  'REQUEST_TIMEOUT',
  'REPLY_DELIVERY_FAILED',
  'TRACKING_UNAVAILABLE',
  'UPSTREAM_UNAVAILABLE',
  'PROVIDER_UNAVAILABLE',
  'LEVEL_ROLE_STALE',
  'STALE_MEMBER',
  'JOB_CONFLICT',
  'READ_CONFLICT',
  'LOG_CHANNEL',
  'PVP_CHANNEL',
  'PVP_DICE_IMAGE_PERMISSION',
  'LOG_PERMISSION',
]);
const errorNames = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'DiscordAPIError',
  'HTTPError',
  'RateLimitError',
  'GatewayRateLimitError',
  'XpError',
  'XpApiError',
]);
const apiSegments = new Set([
  'api',
  'auth',
  'health',
  'me',
  'bot',
  'settings',
  'activity',
  'attendance',
  'lifecycle',
  'access',
  'gift',
  'gifts',
  'nickname',
  'levelroles',
  'forumrewards',
  'quiz',
  'forums',
  'rewards',
  'casinobans',
  'sanctions',
  'history',
  'retry',
  'games',
  'raffle',
  'raffles',
  'shop',
  'rolepolicy',
  'logs',
  'roles',
  'channels',
  'rankings',
  'ledger',
  'audit',
  'admin',
  'summary',
  'members',
  'products',
  'reorder',
  'purchases',
  'orders',
  'action',
  'xp',
  'adjust',
  'role',
  'preview',
  'jobs',
  'sync',
  'slots',
  'wheel',
  'oddEven',
  'dice',
  'owner',
  'guild',
  'hosting',
  'uploads',
  'upload-access',
  'backups',
  'download',
  'restore',
  'status',
  'chunks',
  'start',
  'exchange',
  'callback',
  'logout',
  'refresh',
]);
const identifier = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
    ? value
    : null;
const discordCodes = new Set([
  'InteractionAlreadyReplied',
  'InteractionNotReplied',
  'ClientNotReady',
  'TokenInvalid',
  'DisallowedIntents',
]);
const code = (value) =>
  Number.isSafeInteger(value)
    ? value
    : typeof value === 'string' &&
        (/^[A-Z][A-Z0-9_]{0,63}$/.test(value) || discordCodes.has(value))
      ? value
      : null;
const label = (value) =>
  typeof value === 'string' && /^[\p{L}\p{N}_.:-]{1,80}$/u.test(value)
    ? value
    : null;

export function auditRequestRoute(path) {
  if (typeof path !== 'string') return null;
  return path
    .split('?')[0]
    .split('/')
    .slice(0, 9)
    .map((part) => (!part ? '' : apiSegments.has(part) ? part : ':value'))
    .join('/');
}

export function diagnosticError(error, depth = 0) {
  if (!error) return null;
  const rawName =
    typeof error.name === 'string' ? error.name.split('[')[0] : 'Error';
  const result = {
    name: errorNames.has(rawName) ? rawName : 'Error',
    code:
      code(error.code) ??
      code(error.rawError?.code) ??
      (rawName === 'GatewayRateLimitError' ? 'GATEWAY_RATE_LIMITED' : null),
  };
  const status = error.status ?? error.httpStatus;
  if (Number.isInteger(status) && status >= 100 && status <= 599)
    result.status = status;
  const retryAfter =
    error instanceof XpApiError
      ? error.retryAfter * 1000
      : (error.retryAfter ??
        error.timeToReset ??
        (rawName === 'GatewayRateLimitError'
          ? error.data?.retry_after * 1000
          : undefined));
  if (Number.isFinite(retryAfter) && retryAfter >= 0)
    result.retryAfterMs = Math.min(86400000, Math.ceil(retryAfter));
  if (typeof error.stack === 'string') {
    result.frames = error.stack
      .slice(0, 16384)
      .split('\n')
      .slice(1)
      .flatMap((line) => {
        const match = /\/(xp-[A-Za-z0-9_.-]+\.(?:js|mjs)):(\d+):(\d+)/.exec(
          line,
        );
        return match ? [`${match[1]}:${match[2]}:${match[3]}`] : [];
      })
      .slice(0, 8);
  }
  if (error.cause && error.cause !== error && depth < 2)
    result.cause = diagnosticError(error.cause, depth + 1);
  return result;
}

export function diagnosticLevel(error) {
  if (!error) return 'info';
  if (!(error instanceof XpError)) return 'error';
  if (
    ['INTERNAL_ERROR', 'INVALID_GAME_RECORDS', 'INVALID_RANDOM'].includes(
      error.code,
    )
  )
    return 'error';
  if (Number(error.status) === 500) return 'error';
  if (operational.has(error.code) || Number(error.status) >= 500)
    return 'warning';
  return 'notice';
}

export function recordXpDiagnostic(store, guildId, context, error = null) {
  const source = XP_DIAGNOSTIC_SOURCES.includes(context.source)
    ? context.source
    : 'runtime';
  const record = {
    diagnosticVersion: 1,
    traceId: identifier(context.traceId) ?? randomUUID(),
    source,
    level: levels.includes(context.level)
      ? context.level
      : diagnosticLevel(error),
    code:
      code(context.code) ??
      (error instanceof XpError
        ? (code(error.code) ?? 'UNEXPECTED_ERROR')
        : error
          ? 'UNEXPECTED_ERROR'
          : 'COMPLETED'),
  };
  for (const key of [
    'event',
    'phase',
    'command',
    'component',
    'componentAction',
    'game',
    'state',
    'method',
  ])
    if (label(context[key])) record[key] = context[key];
  for (const key of [
    'actorId',
    'userId',
    'interactionId',
    'requestId',
    'matchId',
    'roleId',
    'channelId',
  ])
    if (identifier(context[key])) record[key] = context[key];
  for (const key of [
    'receivedAt',
    'elapsedMs',
    'interactionAgeMs',
    'acknowledgementMs',
    'acknowledgementAgeMs',
    'jobId',
    'orderId',
    'raffleId',
    'attempt',
    'round',
    'shardId',
    'closeCode',
    'httpStatus',
    'relatedAuditId',
    'gatewayPingMs',
    'eventLoopDelayMs',
    'rssBytes',
  ])
    if (Number.isFinite(context[key]) && context[key] >= 0)
      record[key] = Math.min(Number.MAX_SAFE_INTEGER, Math.round(context[key]));
  for (const key of [
    'deferred',
    'replied',
    'trackingActive',
    'clientReady',
    'stopping',
    'switching',
  ])
    if (typeof context[key] === 'boolean') record[key] = context[key];
  if (context.route) record.route = auditRequestRoute(context.route);
  if (error) record.error = diagnosticError(error);
  const timestamp = Number.isSafeInteger(context.timestamp)
    ? context.timestamp
    : Date.now();
  const actorId = identifier(context.actorId) ?? 'system';
  const output = { guildId: identifier(guildId), actorId, ...record };
  const writeConsole =
    record.level === 'error'
      ? console.error
      : ['warning', 'notice'].includes(record.level)
        ? console.warn
        : console.log;
  writeConsole('XP diagnostic.', output);
  try {
    const saved = store.database
      .prepare(
        'INSERT INTO xp_audit (guild_id,actor_id,action,details_json,created_at) VALUES (?,?,?,?,?)',
      )
      .run(
        guildId,
        actorId,
        `diagnostic.${source}`,
        JSON.stringify(record),
        timestamp,
      );
    return { id: Number(saved.lastInsertRowid), persisted: true };
  } catch (persistenceError) {
    console.error('XP diagnostic persistence failed.', {
      source,
      traceId: record.traceId,
      error: diagnosticError(persistenceError),
      persisted: false,
    });
    return { id: null, persisted: false };
  }
}

const invalidQuery = () => {
  throw new XpError('INVALID_REQUEST');
};
export function readXpAudit(store, guildId, url) {
  const allowed = [
    'before',
    'limit',
    'q',
    'level',
    'source',
    'action',
    'actorId',
    'from',
    'to',
  ];
  const seen = new Set();
  for (const [key] of url.searchParams) {
    if (!allowed.includes(key) || seen.has(key)) invalidQuery();
    seen.add(key);
  }
  const value = (key) => url.searchParams.get(key);
  const limit = value('limit') === null ? 50 : Number(value('limit'));
  if (
    !/^\d{1,3}$/.test(value('limit') ?? '50') ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    invalidQuery();
  const before = value('before') === null ? null : Number(value('before'));
  if (
    before !== null &&
    (!/^[1-9]\d{0,15}$/.test(value('before')) || !Number.isSafeInteger(before))
  )
    invalidQuery();
  const filters = ['a.guild_id = ?'];
  const params = [guildId];
  const add = (sql, ...args) => {
    filters.push(sql);
    params.push(...args);
  };
  const levelSql =
    "CASE WHEN a.action LIKE 'diagnostic.%' THEN COALESCE(json_extract(a.details_json,'$.level'),'error') ELSE 'info' END";
  const sourceSql =
    "CASE WHEN a.action LIKE 'diagnostic.%' THEN json_extract(a.details_json,'$.source') ELSE 'audit' END";
  const level = value('level') ?? 'all';
  if (![...levels, 'all', 'problems'].includes(level)) invalidQuery();
  if (level === 'problems') add(`${levelSql} IN ('warning','error')`);
  else if (level !== 'all') add(`${levelSql} = ?`, level);
  const source = value('source') ?? 'all';
  if (!['all', 'audit', ...XP_DIAGNOSTIC_SOURCES].includes(source))
    invalidQuery();
  if (source !== 'all') add(`${sourceSql} = ?`, source);
  const action = value('action');
  if (action !== null) {
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(action)) invalidQuery();
    add('a.action = ?', action);
  }
  const actorId = value('actorId');
  if (actorId !== null) {
    if (actorId !== 'system' && !/^\d{17,20}$/.test(actorId)) invalidQuery();
    add('a.actor_id = ?', actorId);
  }
  const dates = {};
  for (const key of ['from', 'to']) {
    if (value(key) === null) continue;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value(key)))
      invalidQuery();
    dates[key] = Date.parse(value(key));
    if (!Number.isFinite(dates[key])) invalidQuery();
    const normalized = value(key).replace(
      /Z$/,
      value(key).includes('.') ? 'Z' : '.000Z',
    );
    if (new Date(dates[key]).toISOString() !== normalized) invalidQuery();
    add(`a.created_at ${key === 'from' ? '>=' : '<='} ?`, dates[key]);
  }
  if (dates.from > dates.to) invalidQuery();
  const q = value('q')?.trim() ?? '';
  if (
    q.length > 200 ||
    [...q].some((character) => character.charCodeAt(0) < 32)
  )
    invalidQuery();
  if (q)
    add(
      `(instr(lower(a.actor_id),lower(?)) OR instr(lower(COALESCE(n.display_name,'')),lower(?))
    OR instr(lower(a.action),lower(?)) OR instr(lower(a.details_json),lower(?)))`,
      q,
      q,
      q,
      q,
    );
  const db = store.database;
  const join =
    'FROM xp_audit a LEFT JOIN xp_member_names n ON n.guild_id=a.guild_id AND n.user_id=a.actor_id';
  const where = filters.join(' AND ');
  const total = db
    .prepare(`SELECT COUNT(*) AS n ${join} WHERE ${where}`)
    .get(...params).n;
  const rows = db
    .prepare(
      `
    SELECT a.id,a.actor_id AS actorId,n.display_name AS actorDisplayName,a.action,
      a.details_json AS details,a.created_at AS createdAt,${levelSql} AS level,${sourceSql} AS source
    ${join} WHERE ${where} ${before === null ? '' : 'AND a.id < ?'} ORDER BY a.id DESC LIMIT ?
  `,
    )
    .all(...params, ...(before === null ? [] : [before]), limit + 1);
  const items = rows
    .slice(0, limit)
    .map((row) => ({ ...row, details: JSON.parse(row.details) }));
  return {
    items,
    total,
    limit,
    nextCursor: rows.length > limit ? items.at(-1).id : null,
    actions: db
      .prepare(
        'SELECT DISTINCT action FROM xp_audit WHERE guild_id=? ORDER BY action',
      )
      .all(guildId)
      .map((row) => row.action),
    archived: db
      .prepare(
        'SELECT month,SUM(record_count) AS count FROM xp_audit_summary WHERE guild_id=? GROUP BY month ORDER BY month DESC',
      )
      .all(guildId),
  };
}

let auditWorkerActive = false;
export async function readXpAuditAsync(store, guildId, url) {
  const file = store.database
    .prepare('PRAGMA database_list')
    .all()
    .find((row) => row.name === 'main').file;
  if (!file) return readXpAudit(store, guildId, url);
  if (auditWorkerActive) throw new XpError('AUDIT_BUSY');
  auditWorkerActive = true;
  let worker;
  let timer;
  try {
    worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: 'audit', file, guildId, url: url.href },
      resourceLimits: { maxOldGenerationSizeMb: 32 },
    });
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new XpError('AUDIT_TIMEOUT')), 2000);
      worker.once('error', reject);
      worker.once('exit', (code) => {
        reject(
          new Error(`Audit worker exited without a result (code ${code}).`),
        );
      });
      worker.once('message', (result) => {
        if (result.error)
          reject(
            result.error.code
              ? new XpError(result.error.code)
              : new Error(result.error.message),
          );
        else resolve(result.value);
      });
    });
  } finally {
    clearTimeout(timer);
    try {
      await worker?.terminate();
    } finally {
      auditWorkerActive = false;
    }
  }
}

if (!isMainThread && workerData?.kind === 'audit') {
  const database = new DatabaseSync(workerData.file, {
    readOnly: true,
    allowExtension: false,
  });
  try {
    parentPort.postMessage({
      value: readXpAudit(
        { database },
        workerData.guildId,
        new URL(workerData.url),
      ),
    });
  } catch (error) {
    parentPort.postMessage({
      error: { code: error.code ?? null, message: error.message },
    });
  } finally {
    database.close();
  }
}
