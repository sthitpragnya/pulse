import { createMiddleware } from 'hono/factory';
import { ApiError } from '../../src/contracts/access.ts';
import type { AppDeps } from '../../src/contracts/deps.ts';
import type { AccountVars, PersonVars, Session } from '../../src/contracts/session.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { createApp } from '../../src/server/app.ts';

/** Who the fake session says is signed in; personId null is an account that has chosen no organization. */
export type SignedIn = PersonVars | AccountVars | null;

export function fakeSession(who: SignedIn): Session {
  return {
    requirePerson: createMiddleware<{ Variables: PersonVars }>(async (c, next) => {
      if (!who?.personId || !who.orgId) throw new ApiError('unauthenticated');
      c.set('accountId', who.accountId);
      c.set('personId', who.personId);
      c.set('orgId', who.orgId);
      await next();
    }),
    requireAccount: createMiddleware<{ Variables: AccountVars }>(async (c, next) => {
      if (!who) throw new ApiError('unauthenticated');
      c.set('accountId', who.accountId);
      c.set('personId', who.personId);
      c.set('orgId', who.orgId);
      await next();
    }),
  };
}

const notBuilt = (): never => {
  throw new Error('not built yet');
};

/**
 * The app as `as` sees it, without Access. Pass `db`, and whatever else the routes under test call:
 * anything left out throws when used.
 */
export function testApp({ as = null, ...overrides }: Partial<AppDeps> & { as?: SignedIn } = {}) {
  const deps: AppDeps = {
    db: { asPerson: notBuilt, asOrg: notBuilt, asPlatform: notBuilt, close: notBuilt },
    env: loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://unused',
      PULSE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    }),
    mailer: { send: async () => notBuilt() },
    session: fakeSession(as),
    fetchSource: async () => notBuilt(),
    messenger: { sendDm: async () => notBuilt() },
    ask: async () => notBuilt(),
    renderPng: notBuilt,
    ...overrides,
  };
  return { app: createApp(deps), deps };
}
