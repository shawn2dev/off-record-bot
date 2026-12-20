const paths = new Set([
  '/',
  '/events/santa',
  '/widgets/off-record/off-record.css',
  '/scripts/off-record-auth.js',
  '/scripts/off-record-config.js',
  '/scripts/off-record-core.js',
  '/scripts/off-record-dashboard.js',
  '/scripts/off-record-error.js',
  '/scripts/off-record-locale.js',
  '/scripts/off-record-profile-emblems.js',
  '/scripts/off-record-standalone.js',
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
]);
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  'connect-src https://off-record-xp-api.cbycdy2.workers.dev',
  "img-src 'self' https:",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

function protect(response) {
  const result = new Response(response.body, response);
  result.headers.set('Content-Security-Policy', policy);
  result.headers.set('Referrer-Policy', 'no-referrer');
  result.headers.set('X-Content-Type-Options', 'nosniff');
  result.headers.set('X-Frame-Options', 'DENY');
  result.headers.set('Strict-Transport-Security', 'max-age=31536000');
  result.headers.set(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=()',
  );
  result.headers.set('Cache-Control', 'no-store');
  return result;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin !== 'https://dashboard.off-record-bot.workers.dev')
      return protect(new Response(null, { status: 403 }));
    if (!['GET', 'HEAD'].includes(request.method))
      return protect(
        new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } }),
      );
    if (url.href.length > 4096)
      return protect(new Response(null, { status: 414 }));
    if (!paths.has(url.pathname))
      return protect(new Response(null, { status: 404 }));
    if (typeof env.ASSETS?.fetch !== 'function') {
      console.error('Dashboard Worker requires its static assets binding.');
      return protect(new Response(null, { status: 503 }));
    }
    const dashboard = url.pathname === '/';
    const santa = url.pathname === '/events/santa';
    if (dashboard) url.pathname = '/dashboard.html';
    if (santa) url.pathname = '/santa.html';
    url.search = '';
    try {
      const response = await env.ASSETS.fetch(
        new Request(url, { method: request.method }),
      );
      if (response.status !== 200) {
        console.error('Dashboard asset is unavailable.', {
          path: url.pathname,
          status: response.status,
        });
        return protect(new Response(null, { status: 503 }));
      }
      const result = protect(response);
      if (dashboard || santa)
        result.headers.set('Content-Type', 'text/html; charset=utf-8');
      return result;
    } catch (error) {
      console.error('Dashboard asset fetch failed.', { name: error.name });
      return protect(new Response(null, { status: 503 }));
    }
  },
};
