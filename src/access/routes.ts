import { Hono } from 'hono';
import type { AppDeps } from '../contracts/deps.ts';
import { accountRoutes } from './accounts.ts';
import { googleRoutes } from './google.ts';
import { orgRoutes } from './orgs.ts';

export function routes(deps: AppDeps): Hono {
  const app = new Hono();
  accountRoutes(app, deps);
  googleRoutes(app, deps);
  orgRoutes(app, deps);
  return app;
}
