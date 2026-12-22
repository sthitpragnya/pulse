import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routes as access } from '../access/routes.ts';
import { routes as ask } from '../ask/routes.ts';
import { routes as connectors } from '../connectors/routes.ts';
import type { Db } from '../lib/db.ts';
import type { Env } from '../lib/env.ts';
import { log } from '../lib/log.ts';
import type { Mailer } from '../lib/mailer.ts';
import { routes as pipeline } from '../pipeline/routes.ts';
import { routes as slack } from '../slack/routes.ts';

export type AppDeps = { db: Db; env: Env; mailer: Mailer };

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  // Hono's default prints the raw error, which can carry row values or request headers.
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    log.error('request failed', { error });
    return c.text('Internal Server Error', 500);
  });
  app.get('/healthz', (c) => c.json({ ok: true }));
  for (const routes of [access, connectors, pipeline, slack, ask]) app.route('/', routes(deps));
  return app;
}
