import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import worker from '../src/xp-worker.js';

const API = 'https://off-record-xp-api.cbycdy2.workers.dev';
const SITE = 'https://off-record-bot.cbycdy2.workers.dev';
const config = readFileSync(
  new URL('../deploy/xp/wrangler.toml', import.meta.url),
  'utf8',
);
const policies = Object.fromEntries(
  Array.from(
    config.matchAll(
      /\[\[ratelimits\]\]\s+name = "([^"]+)"\s+namespace_id = "(\d+)"\s+simple = \{ limit = (\d+), period = (\d+) \}/g,
    ),
    ([, name, namespace, limit, period]) => [
      name,
      { namespace, limit: Number(limit), period: Number(period) },
    ],
  ),
);

function request(
  path = '/api/me',
  { country = 'KR', ip = '203.0.113.1', headers = {}, ...init } = {},
) {
  const result = new Request(`${API}${path}`, {
    ...init,
    headers: {
      Origin: SITE,
      ...(ip === null ? {} : { 'CF-Connecting-IP': ip }),
      ...headers,
    },
  });
  Object.defineProperty(result, 'cf', { value: { country } });
  return result;
}

function fixture() {
  const clock = { now: 0 };
  const upstream = sinon.stub().callsFake(async () => new Response('{}'));
  const env = {
    XP_API_ORIGIN: API,
    XP_API_ALLOWED_SITE_ORIGINS: SITE,
    PRIVATE_API: { fetch: upstream },
  };
  for (const [name, policy] of Object.entries(policies)) {
    const entries = new Map();
    env[name] = {
      limit: sinon.stub().callsFake(async ({ key, delta = 1 }) => {
        let entry = entries.get(key);
        if (!entry || entry.expires <= clock.now) {
          entry = { count: 0, expires: clock.now + policy.period * 1000 };
          entries.set(key, entry);
        }
        if (entry.count >= policy.limit) return { success: false };
        entry.count += delta;
        return { success: true };
      }),
    };
  }
  return { env, clock, upstream };
}

describe('XP edge abuse defenses', () => {
  afterEach(() => sinon.restore());

  it('deploys eight independent namespaces with the exact tested limits', () => {
    expect(
      Object.fromEntries(
        Object.entries(policies).map(([name, value]) => [
          name,
          [value.limit, value.period],
        ]),
      ),
    ).to.deep.equal({
      EDGE_IP_BURST: [40, 10],
      EDGE_IP_MINUTE: [180, 60],
      EDGE_PATTERN_BURST: [120, 10],
      EDGE_PATTERN_MINUTE: [600, 60],
      EDGE_FOREIGN_IP_BURST: [20, 10],
      EDGE_FOREIGN_IP_MINUTE: [60, 60],
      EDGE_FOREIGN_PATTERN_BURST: [40, 10],
      EDGE_FOREIGN_PATTERN_MINUTE: [180, 60],
    });
    expect(
      new Set(Object.values(policies).map((value) => value.namespace)).size,
    ).to.equal(8);
  });

  for (const country of ['KR', 'US', 'JP', null, 'XX', 'T1']) {
    const normal = ['KR', 'US'].includes(country);
    it(`applies the exact ${normal ? 40 : 20}-request IP burst for ${country ?? 'unknown'} traffic and resets after ten seconds`, async () => {
      const { env, clock, upstream } = fixture();
      const maximum = normal ? 40 : 20;
      for (let index = 0; index < maximum; index += 1)
        expect(
          (await worker.fetch(request('/api/me', { country }), env)).status,
        ).to.equal(200);
      const denied = await worker.fetch(request('/api/me', { country }), env);
      expect(denied.status).to.equal(429);
      expect(denied.headers.get('Retry-After')).to.equal('10');
      expect(denied.headers.get('Access-Control-Allow-Origin')).to.equal(SITE);
      expect(denied.headers.get('Access-Control-Expose-Headers')).to.equal(
        'Retry-After',
      );
      expect((await denied.json()).error).to.deep.equal({
        code: 'RATE_LIMITED',
        message: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.',
      });
      expect(upstream.callCount).to.equal(maximum);
      clock.now = 10000;
      expect(
        (await worker.fetch(request('/api/me', { country }), env)).status,
      ).to.equal(200);
    });
  }

  for (const [country, maximum, burst] of [
    ['US', 180, 40],
    ['FR', 60, 20],
  ]) {
    it(`also enforces ${maximum} requests per minute for ${country} below the burst threshold`, async () => {
      const { env, clock, upstream } = fixture();
      for (let index = 0; index < maximum; index += 1) {
        clock.now = Math.floor(index / burst) * 10000;
        expect(
          (await worker.fetch(request('/api/me', { country }), env)).status,
        ).to.equal(200);
      }
      clock.now = Math.floor(maximum / burst) * 10000;
      const response = await worker.fetch(request('/api/me', { country }), env);
      expect(response.status).to.equal(429);
      expect(response.headers.get('Retry-After')).to.equal('60');
      expect(upstream.callCount).to.equal(maximum);
      clock.now = 60000;
      expect(
        (await worker.fetch(request('/api/me', { country }), env)).status,
      ).to.equal(200);
    });
  }

  it('does not trust country, proxy-address or bearer claims supplied as headers', async () => {
    const { env } = fixture();
    await worker.fetch(
      request('/api/me', {
        country: 'JP',
        headers: {
          'CF-IPCountry': 'US',
          'X-Country': 'KR',
          'X-Forwarded-For': '198.51.100.1',
          Authorization: 'Bearer private-token',
        },
      }),
      env,
    );
    expect(env.EDGE_FOREIGN_IP_BURST.limit.calledOnce).to.equal(true);
    expect(env.EDGE_IP_BURST.limit.firstCall.args[0].key).to.equal(
      'ip:v4:203.0.113.1',
    );
    expect(JSON.stringify(env.EDGE_PATTERN_BURST.limit.args)).not.to.contain(
      'private-token',
    );
  });

  for (const [country, maximum] of [
    ['KR', 120],
    ['DE', 40],
  ]) {
    it(`blocks a same-pattern ${country} flood spread over many IPs despite changing queries`, async () => {
      const { env, upstream } = fixture();
      for (let index = 0; index <= maximum; index += 1) {
        const response = await worker.fetch(
          request(`/api/members?ids=${index}&nonce=${index}`, {
            country,
            ip: `198.51.100.${index + 1}`,
          }),
          env,
        );
        expect(response.status).to.equal(index === maximum ? 429 : 200);
      }
      expect(upstream.callCount).to.equal(maximum);
      expect(
        new Set(env.EDGE_PATTERN_BURST.limit.args.map(([arg]) => arg.key)),
      ).to.deep.equal(new Set(['pattern:read:members']));
    });
  }

  it('groups changing product IDs and bodies without inspecting or consuming a write body', async () => {
    const { env, upstream } = fixture();
    for (let index = 0; index <= 60; index += 1) {
      const response = await worker.fetch(
        request(`/api/products/item-${index}`, {
          method: 'PUT',
          ip: `198.51.100.${index + 1}`,
          body: JSON.stringify({ key: `private-${index}` }),
        }),
        env,
      );
      expect(response.status).to.equal(index === 60 ? 429 : 200);
    }
    expect(upstream.callCount).to.equal(60);
    const init = upstream.firstCall.args[1];
    expect(await new Response(init.body).text()).to.equal(
      '{"key":"private-0"}',
    );
    expect(JSON.stringify(env.EDGE_PATTERN_BURST.limit.args)).not.to.contain(
      'private-',
    );
  });

  for (const [country, maximum, perWindow] of [
    ['US', 600, 120],
    ['AU', 180, 30],
  ]) {
    it(`enforces the ${country} shared read-minute budget even when IPs and route families vary`, async () => {
      const { env, clock } = fixture();
      const routes = ['me', 'members', 'rankings', 'settings'];
      for (let index = 0; index <= maximum; index += 1) {
        clock.now =
          Math.floor(index / perWindow) * (country === 'US' ? 10000 : 8000);
        const response = await worker.fetch(
          request(`/api/${routes[index % 4]}`, {
            country,
            ip: `198.51.${Math.floor(index / 250)}.${(index % 250) + 1}`,
          }),
          env,
        );
        expect(response.status).to.equal(index === maximum ? 429 : 200);
        if (index === maximum)
          expect(response.headers.get('Retry-After')).to.equal('60');
      }
    });
  }

  for (const [country, maximum] of [
    ['KR', 60],
    ['GB', 18],
  ]) {
    it(`bounds distributed ${country} OAuth traffic without using state or code as counter keys`, async () => {
      const { env, clock } = fixture();
      for (let index = 0; index <= maximum; index += 1) {
        clock.now = index * (country === 'KR' ? 900 : 1500);
        const response = await worker.fetch(
          request(`/auth/callback?code=private-${index}`, {
            country,
            ip: `198.51.100.${index + 1}`,
          }),
          env,
        );
        expect(response.status).to.equal(index === maximum ? 429 : 200);
      }
      expect(JSON.stringify(env.EDGE_PATTERN_MINUTE.limit.args)).not.to.contain(
        'private-',
      );
    });
  }

  it('shares an IPv6 /64 across equivalent spellings and rotating interface addresses', async () => {
    const { env } = fixture();
    for (let index = 0; index <= 40; index += 1) {
      const ip =
        index % 2
          ? `2001:0db8:0000:0001:0:0:0:${(index + 1).toString(16)}`
          : `2001:db8:0:1::${(index + 1).toString(16)}`;
      const response = await worker.fetch(request('/api/me', { ip }), env);
      expect(response.status).to.equal(index === 40 ? 429 : 200);
    }
    expect(
      (await worker.fetch(request('/api/me', { ip: '2001:db8:0:2::1' }), env))
        .status,
    ).to.equal(200);
  });

  it('normalizes IPv4-mapped addresses without grouping unrelated IPv4 users', async () => {
    const { env } = fixture();
    for (let index = 0; index <= 40; index += 1) {
      const ip = index % 2 ? '::ffff:203.0.113.1' : '203.0.113.1';
      expect(
        (await worker.fetch(request('/api/me', { ip }), env)).status,
      ).to.equal(index === 40 ? 429 : 200);
    }
    expect(
      (
        await worker.fetch(
          request('/api/me', { ip: '::ffff:203.0.113.2' }),
          env,
        )
      ).status,
    ).to.equal(200);
  });

  it('explicitly denies missing or malformed client identities before contacting the backend', async () => {
    const { env, upstream } = fixture();
    for (const ip of [
      null,
      'not-an-ip',
      '256.0.0.1',
      '2001:db8:::1',
      '::1%lo0',
    ]) {
      expect(
        (await worker.fetch(request('/api/me', { ip }), env)).status,
      ).to.equal(403);
    }
    expect(upstream.called).to.equal(false);
  });

  it('fails closed with a sanitized error when configuration or the limiter service fails', async () => {
    const log = sinon.stub(console, 'error');
    for (const mode of ['missing', 'throws', 'invalid']) {
      const { env, upstream } = fixture();
      if (mode === 'missing') delete env.EDGE_IP_BURST;
      if (mode === 'throws')
        env.EDGE_IP_BURST.limit.rejects(
          new Error('private-code private-token'),
        );
      if (mode === 'invalid')
        env.EDGE_IP_BURST.limit.resolves({ success: 'yes' });
      const response = await worker.fetch(
        request('/auth/callback?code=private-code'),
        env,
      );
      expect(response.status).to.equal(503);
      expect(response.headers.get('Retry-After')).to.equal('5');
      expect(upstream.called).to.equal(false);
    }
    expect(log.callCount).to.equal(3);
    expect(JSON.stringify(log.args)).not.to.contain('private-code');
    expect(JSON.stringify(log.args)).not.to.contain('private-token');
  });

  it('preserves normal international login/dashboard preflight bursts and does not expose errors to untrusted origins', async () => {
    const { env } = fixture();
    for (const path of ['/auth/start', '/auth/callback', '/auth/exchange']) {
      expect(
        (await worker.fetch(request(path, { country: 'CA' }), env)).status,
      ).to.equal(200);
    }
    for (const path of [
      '/api/me',
      '/api/settings',
      '/api/roles',
      '/api/shop',
    ]) {
      for (const method of ['OPTIONS', 'GET'])
        expect(
          (await worker.fetch(request(path, { country: 'CA', method }), env))
            .status,
        ).to.equal(200);
    }
    const blocked = fixture();
    blocked.env.EDGE_IP_BURST.limit.resolves({ success: false });
    const response = await worker.fetch(
      request('/api/me', {
        headers: { Origin: 'https://untrusted.example' },
      }),
      blocked.env,
    );
    expect(response.status).to.equal(429);
    expect(response.headers.has('Access-Control-Allow-Origin')).to.equal(false);
  });
});
