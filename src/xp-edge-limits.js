import { XpApiError } from './xp-api-errors.js';

const normalCountries = new Set(['KR', 'US']);
const resources = new Set([
  'me',
  'bot',
  'members',
  'rankings',
  'ledger',
  'settings',
  'roles',
  'channels',
  'logs',
  'shop',
  'orders',
  'products',
  'games',
  'santa',
  'gifts',
  'xp',
  'jobs',
  'admin',
  'audit',
  'owner',
  'raffles',
]);
const periods = {
  EDGE_IP_BURST: 10,
  EDGE_IP_MINUTE: 60,
  EDGE_PATTERN_BURST: 10,
  EDGE_PATTERN_MINUTE: 60,
  EDGE_FOREIGN_IP_BURST: 10,
  EDGE_FOREIGN_IP_MINUTE: 60,
  EDGE_FOREIGN_PATTERN_BURST: 10,
  EDGE_FOREIGN_PATTERN_MINUTE: 60,
};

function clientNetwork(request) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (typeof ip !== 'string') throw new XpApiError('INVALID_REQUEST', 403);
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
    const bytes = ip.split('.').map(Number);
    if (bytes.every((byte) => byte <= 255)) return `v4:${bytes.join('.')}`;
  } else if (ip.includes(':') && /^[\da-f:.]+$/i.test(ip)) {
    let canonical;
    try {
      canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    } catch {
      throw new XpApiError('INVALID_REQUEST', 403);
    }
    const [left, right] = canonical.split('::');
    const start = left ? left.split(':') : [];
    const end = right ? right.split(':') : [];
    const words = [
      ...start,
      ...Array(8 - start.length - end.length).fill('0'),
      ...end,
    ].map((word) => parseInt(word, 16));
    if (words.slice(0, 5).every((word) => word === 0) && words[5] === 65535)
      return `v4:${[words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join('.')}`;
    // Share an IPv6 /64 budget so rotating addresses cannot reset the limit.
    return `v6:${words
      .slice(0, 4)
      .map((word) => word.toString(16))
      .join(':')}/64`;
  }
  throw new XpApiError('INVALID_REQUEST', 403);
}

function requestPattern(request, url) {
  if (request.method === 'OPTIONS')
    return { bucket: 'read', pattern: 'preflight', burst: 1, minute: 1 };
  if (url.pathname.startsWith('/auth/'))
    return { bucket: 'auth', pattern: 'auth', burst: 3, minute: 10 };
  if (url.pathname === '/health')
    return { bucket: 'read', pattern: 'health', burst: 1, minute: 5 };
  const bucket = request.method === 'GET' ? 'read' : 'write';
  const resource = url.pathname.split('/')[2];
  return {
    bucket,
    pattern: `${bucket}:${resources.has(resource) ? resource : 'other'}`,
    burst: bucket === 'write' ? 2 : 1,
    minute: bucket === 'write' ? 5 : 1,
  };
}

export async function enforceXpEdgeLimits(request, env, url) {
  for (const name of Object.keys(periods)) {
    if (typeof env[name]?.limit !== 'function')
      throw new TypeError(`Missing XP edge limiter binding: ${name}`);
  }
  const network = clientNetwork(request);
  const foreign = !normalCountries.has(request.cf?.country);
  const pattern = requestPattern(request, url);
  const checks = [
    ['IP_BURST', `ip:${network}`, 1],
    ['IP_MINUTE', `ip:${network}`, 1],
    ['PATTERN_BURST', `pattern:${pattern.pattern}`, pattern.burst],
    ['PATTERN_MINUTE', `group:${pattern.bucket}`, pattern.minute],
  ];
  for (const [suffix, key, delta] of checks) {
    const names = foreign
      ? [`EDGE_${suffix}`, `EDGE_FOREIGN_${suffix}`]
      : [`EDGE_${suffix}`];
    for (const name of names) {
      const result = await env[name].limit({ key, delta });
      if (typeof result?.success !== 'boolean')
        throw new TypeError('Invalid XP edge limiter response.');
      if (!result.success)
        throw new XpApiError('RATE_LIMITED', 429, periods[name]);
    }
  }
}
