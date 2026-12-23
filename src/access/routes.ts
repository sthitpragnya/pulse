import { Hono } from 'hono';
import type { AppDeps } from '../contracts/deps.ts';
import { accountRoutes } from './accounts.ts';
import { googleRoutes } from './google.ts';
import { grantRoutes } from './grants.ts';
import { orgRoutes } from './orgs.ts';
import { peopleRoutes } from './people.ts';
import { whyRoutes } from './why.ts';

export function routes(deps: AppDeps): Hono {
  const app = new Hono();
  accountRoutes(app, deps);
  googleRoutes(app, deps);
  orgRoutes(app, deps);
  peopleRoutes(app, deps);
  grantRoutes(app, deps);
  whyRoutes(app, deps);
  return app;
}
