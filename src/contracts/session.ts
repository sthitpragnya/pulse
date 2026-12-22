import type { MiddlewareHandler } from 'hono';

export type PersonVars = { accountId: string; personId: string; orgId: string };
/** A signed-in account that may not have chosen an organization. */
export type AccountVars = { accountId: string; personId: string | null; orgId: string | null };

/**
 * Access implements it. Each sets its variables on the context, or answers 401. Both also refuse a changing request
 * from another origin, so routes behind them need no check of their own; Access's public POST routes do it
 * themselves (R49). Pass them per route: a Hono app typed with these Variables is not the Hono that routes() returns.
 */
export type Session = {
  requirePerson: MiddlewareHandler<{ Variables: PersonVars }>;
  requireAccount: MiddlewareHandler<{ Variables: AccountVars }>;
};
