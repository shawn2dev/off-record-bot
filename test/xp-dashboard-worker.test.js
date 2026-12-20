import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import sinon from 'sinon';
import { readFileSync } from 'node:fs';
import worker from '../src/xp-dashboard-worker.js';

const origin = 'https://dashboard.off-record-bot.workers.dev';
const request = (path, init) => new Request(`${origin}${path}`, init);

describe('Privacy-preserving dashboard Worker', () => {
  afterEach(() => sinon.restore());

  it('keeps the retired Worker unpublished while the official Worker remains public', () => {
    const retired = readFileSync(
      new URL('../deploy/dashboard/wrangler.toml', import.meta.url),
      'utf8',
    );
    const official = readFileSync(
      new URL('../deploy/dashboard-public/wrangler.toml', import.meta.url),
      'utf8',
    );
    expect(retired).to.match(/^workers_dev = false$/m);
    expect(retired).to.match(/^preview_urls = false$/m);
    expect(official).to.match(/^workers_dev = true$/m);
  });

  it('rejects the retired hostname over HTTP and HTTPS before reading assets or redirecting visitors', async () => {
    const fetch = sinon.stub();
    for (const protocol of ['http:', 'https:']) {
      for (const path of ['/', '/scripts/off-record-config.js']) {
        const response = await worker.fetch(
          new Request(`${protocol}//off-record-bot.cbycdy2.workers.dev${path}`),
          { ASSETS: { fetch } },
        );
        expect(response.status).to.equal(403);
        expect(response.headers.has('Location')).to.equal(false);
      }
    }
    expect(fetch.called).to.equal(false);
  });

  it('serves the app shell without passing OAuth codes, cookies or headers to asset storage', async () => {
    const fetch = sinon
      .stub()
      .resolves(new Response('<html lang="ko"></html>'));
    const response = await worker.fetch(
      request('/?offrecord_code=one-use&offrecord_error=denied', {
        headers: {
          Authorization: 'private-bearer',
          Cookie: 'private-cookie',
          'X-Forwarded-Host': 'attacker.test',
        },
      }),
      { ASSETS: { fetch } },
    );
    const assetRequest = fetch.firstCall.args[0];
    expect(assetRequest.url).to.equal(`${origin}/dashboard.html`);
    expect([...assetRequest.headers]).to.deep.equal([]);
    expect(response.status).to.equal(200);
    expect(response.headers.get('Location')).to.equal(null);
    expect(response.headers.get('Cache-Control')).to.equal('no-store');
    expect(response.headers.get('Content-Type')).to.equal(
      'text/html; charset=utf-8',
    );
    expect(response.headers.get('Referrer-Policy')).to.equal('no-referrer');
    expect(response.headers.get('X-Content-Type-Options')).to.equal('nosniff');
    expect(response.headers.get('X-Frame-Options')).to.equal('DENY');
    const csp = response.headers.get('Content-Security-Policy');
    expect(csp).to.include("script-src 'self'");
    expect(csp).to.include("frame-ancestors 'none'");
    expect(csp).not.to.include('unsafe-inline');
  });

  it('only serves allowlisted app modules and CSS, supporting HEAD', async () => {
    const fetch = sinon.stub().resolves(new Response(null));
    for (const path of [
      '/scripts/off-record-auth.js',
      '/scripts/off-record-config.js',
      '/scripts/off-record-core.js',
      '/scripts/off-record-dashboard.js',
      '/scripts/off-record-error.js',
      '/scripts/off-record-locale.js',
      '/scripts/off-record-profile-emblems.js',
      '/scripts/off-record-standalone.js',
      '/widgets/off-record/off-record.css',
      '/scripts/off-record-santa-standalone.js',
      '/scripts/off-record-santa-page.js',
      '/scripts/off-record-santa-game.js',
      '/scripts/off-record-santa-engine.js',
      '/scripts/off-record-santa-replay.js',
      '/scripts/off-record-santa-audio.js',
      '/scripts/off-record-santa-media.js',
      '/widgets/santa-game/santa-game.css',
      '/widgets/santa-game/portrait.jpg',
      '/widgets/santa-game/success.jpg',
      '/widgets/santa-game/failure.jpg',
    ]) {
      const response = await worker.fetch(request(path, { method: 'HEAD' }), {
        ASSETS: { fetch },
      });
      expect(response.status).to.equal(200);
      expect(fetch.lastCall.args[0].method).to.equal('HEAD');
    }
    expect(fetch.callCount).to.equal(20);
  });

  it('serves the separate game shell for GET and HEAD without forwarding OAuth data to asset storage', async () => {
    const fetch = sinon.stub().resolves(new Response(null));
    for (const method of ['GET', 'HEAD']) {
      const response = await worker.fetch(
        request('/events/santa?offrecord_code=one-use', {
          method,
          headers: { Cookie: 'private-cookie' },
        }),
        { ASSETS: { fetch } },
      );
      expect(fetch.lastCall.args[0].url).to.equal(`${origin}/santa.html`);
      expect(fetch.lastCall.args[0].method).to.equal(method);
      expect([...fetch.lastCall.args[0].headers]).to.deep.equal([]);
      expect(response.status).to.equal(200);
      expect(response.headers.get('Content-Type')).to.equal(
        'text/html; charset=utf-8',
      );
      expect(response.headers.get('Cache-Control')).to.equal('no-store');
      expect(response.headers.get('Content-Security-Policy')).to.include(
        "script-src 'self'",
      );
    }
  });

  it('serves versioned app modules without forwarding version or callback parameters to asset storage', async () => {
    const fetch = sinon
      .stub()
      .resolves(new Response('export const APP_PATH = "/";'));
    const response = await worker.fetch(
      request(
        '/scripts/off-record-config.js?v=0123456789abcdef&offrecord_code=one-use',
      ),
      { ASSETS: { fetch } },
    );
    expect(response.status).to.equal(200);
    expect(fetch.firstCall.args[0].url).to.equal(
      `${origin}/scripts/off-record-config.js`,
    );
    expect(response.headers.get('Cache-Control')).to.equal('no-store');
  });

  it('rejects source files, AEM bootstrap, unknown paths, methods and origins before reading assets', async () => {
    const fetch = sinon.stub();
    for (const path of [
      '/.env',
      '/.git/config',
      '/README.md',
      '/package.json',
      '/test/core.test.mjs',
      '/scripts/aem.js',
      '/scripts/scripts.js',
      '/dashboard.html',
      '/santa.html',
      '/dashboard',
      '/dashboard/',
      '/api/me',
      '/auth/callback',
      '/%2fscripts/off-record-auth.js',
    ]) {
      expect(
        (await worker.fetch(request(path), { ASSETS: { fetch } })).status,
      ).to.equal(404);
    }
    expect(
      (
        await worker.fetch(request('/', { method: 'POST' }), {
          ASSETS: { fetch },
        })
      ).status,
    ).to.equal(405);
    expect(
      (
        await worker.fetch(new Request('https://other.example/'), {
          ASSETS: { fetch },
        })
      ).status,
    ).to.equal(403);
    expect(
      (
        await worker.fetch(request(`/?${'x'.repeat(4096)}`), {
          ASSETS: { fetch },
        })
      ).status,
    ).to.equal(414);
    expect(fetch.called).to.equal(false);
  });

  it('rejects removed dashboard paths without redirecting OAuth parameters', async () => {
    const fetch = sinon.stub();
    for (const path of ['/dashboard', '/dashboard/']) {
      const response = await worker.fetch(
        request(`${path}?offrecord_code=one-use`),
        { ASSETS: { fetch } },
      );
      expect(response.status).to.equal(404);
      expect(response.headers.get('Location')).to.equal(null);
      expect(response.headers.get('Referrer-Policy')).to.equal('no-referrer');
    }
    expect(fetch.called).to.equal(false);
  });

  it('explicitly fails for missing bindings, asset redirects or missing files', async () => {
    sinon.stub(console, 'error');
    expect((await worker.fetch(request('/'), {})).status).to.equal(503);
    for (const status of [301, 404, 500]) {
      const response = await worker.fetch(request('/'), {
        ASSETS: {
          fetch: async () =>
            new Response(null, {
              status,
              headers: { Location: 'https://untrusted.example' },
            }),
        },
      });
      expect(response.status).to.equal(503);
      expect(response.headers.get('Location')).to.equal(null);
    }
    expect(
      (
        await worker.fetch(request('/'), {
          ASSETS: {
            fetch: async () => {
              throw new Error('unavailable');
            },
          },
        })
      ).status,
    ).to.equal(503);
  });
});
