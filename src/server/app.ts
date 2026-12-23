import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routes as access } from '../access/routes.ts';
import { routes as ask } from '../ask/routes.ts';
import { routes as connectors } from '../connectors/routes.ts';
import { ApiError, type ErrorCode } from '../contracts/access.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { Busy } from '../lib/db.ts';
import { log } from '../lib/log.ts';
import { routes as pipeline } from '../pipeline/routes.ts';
import { routes as slack } from '../slack/routes.ts';

export type { AppDeps };

const STATUS = {
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  last_admin: 409,
  rate_limited: 429,
  internal: 500,
} as const satisfies Record<ErrorCode, number>;

// Everything of the pages comes from this server. Only styles may be written in place: charts and React's `style`.
const SAFETY = {
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};

/** `webDir`: the built pages. Without it there are none, as in development, where Vite serves them. */
export function createApp(deps: AppDeps, webDir?: string): Hono {
  const app = new Hono();
  // Hono's default prints the raw error, which can carry row values or request headers.
  app.onError((thrown, c) => {
    const error = thrown instanceof Busy ? new ApiError('rate_limited', 'Too much is going on at once. Please try again.') : thrown;
    if (error instanceof ApiError) {
      if (error.code === 'internal') log.error('request failed', { error });
      return c.json({ error: error.code, ...(error.shown && { message: error.shown }) }, STATUS[error.code]);
    }
    if (error instanceof HTTPException) {
      const known = Object.entries(STATUS).find(([, status]) => status === error.status)?.[0];
      return c.json({ error: known ?? (error.status < 500 ? 'invalid' : 'internal') }, error.status);
    }
    log.error('request failed', { error });
    return c.json({ error: 'internal' }, 500);
  });
  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.use(async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SAFETY)) c.res.headers.set(name, value);
  });
  app.get('/healthz', (c) => c.json({ ok: true }));
  for (const routes of [access, connectors, pipeline, slack, ask]) app.route('/', routes(deps));
  if (webDir) {
    const page = serveStatic({ root: webDir, path: 'index.html' });
    app.get('*', async (c, next) => {
      await next();
      if (!c.res.ok) return;
      // The build puts a hash of the content into the names under /assets.
      const hashed = c.req.path.startsWith('/assets/');
      c.res.headers.set('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
    });
    app.get('*', serveStatic({ root: webDir }), (c, next) =>
      /^\/(api|auth|slack|assets)(\/|$)/.test(c.req.path) ? next() : page(c, next),
    );
  }
  return app;
}
