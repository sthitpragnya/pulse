import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routes as access } from '../access/routes.ts';
import { routes as ask } from '../ask/routes.ts';
import { routes as connectors } from '../connectors/routes.ts';
import { ApiError, type ErrorCode } from '../contracts/access.ts';
import type { AppDeps } from '../contracts/deps.ts';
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

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  // Hono's default prints the raw error, which can carry row values or request headers.
  app.onError((error, c) => {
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
  app.get('/healthz', (c) => c.json({ ok: true }));
  for (const routes of [access, connectors, pipeline, slack, ask]) app.route('/', routes(deps));
  return app;
}
