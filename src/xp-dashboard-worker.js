const paths = new Set([
  '/dashboard',
  '/widgets/off-record/off-record.css',
  '/scripts/off-record-auth.js',
  '/scripts/off-record-config.js',
  '/scripts/off-record-core.js',
  '/scripts/off-record-dashboard.js',
  '/scripts/off-record-error.js',
  '/scripts/off-record-locale.js',
  '/scripts/off-record-standalone.js',
]);
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  'connect-src https://off-record-xp-api.cbycdy2.workers.dev',
  "img-src 'self' https://cdn.discordapp.com https://media.discordapp.net",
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
    if (url.origin !== 'https://off-record-bot.cbycdy2.workers.dev')
      return protect(new Response(null, { status: 403 }));
    if (!['GET', 'HEAD'].includes(request.method))
      return protect(
        new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } }),
      );
    if (url.href.length > 4096)
      return protect(new Response(null, { status: 414 }));
    if (url.pathname === '/' || url.pathname === '/dashboard/') {
      url.pathname = '/dashboard';
      return protect(
        new Response(null, { status: 302, headers: { Location: url.href } }),
      );
    }
    if (!paths.has(url.pathname))
      return protect(new Response(null, { status: 404 }));
    if (typeof env.ASSETS?.fetch !== 'function') {
      console.error('Dashboard Worker requires its static assets binding.');
      return protect(new Response(null, { status: 503 }));
    }
    const dashboard = url.pathname === '/dashboard';
    if (dashboard) url.pathname = '/dashboard.html';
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
      if (dashboard)
        result.headers.set('Content-Type', 'text/html; charset=utf-8');
      return result;
    } catch (error) {
      console.error('Dashboard asset fetch failed.', { name: error.name });
      return protect(new Response(null, { status: 503 }));
    }
  },
};
