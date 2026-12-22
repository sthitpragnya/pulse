import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routes as access } from '../access/routes.ts';
import { routes as ask } from '../ask/routes.ts';
import { routes as connectors } from '../connectors/routes.ts';
import { Forbidden, NotFound } from '../contracts/access.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { log } from '../lib/log.ts';
import { routes as pipeline } from '../pipeline/routes.ts';
import { routes as slack } from '../slack/routes.ts';

export type { AppDeps };

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  // Hono's default prints the raw error, which can carry row values or request headers.
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    // Fixed bodies: a hidden thing must look exactly like one that does not exist.
    if (error instanceof NotFound) return c.json({ error: 'not_found' }, 404);
    if (error instanceof Forbidden) return c.json({ error: 'forbidden' }, 403);
    log.error('request failed', { error });
    return c.text('Internal Server Error', 500);
  });
  app.get('/healthz', (c) => c.json({ ok: true }));
  for (const routes of [access, connectors, pipeline, slack, ask]) app.route('/', routes(deps));
  return app;
}
