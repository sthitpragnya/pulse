import type { MiddlewareHandler } from 'hono';

export type PersonVars = { accountId: string; personId: string; orgId: string };
/** A signed-in account that may not have chosen an organization. */
export type AccountVars = { accountId: string; personId: string | null; orgId: string | null };

/** Access implements it. Each sets its variables on the context, or answers 401. */
export type Session = {
  requirePerson: MiddlewareHandler<{ Variables: PersonVars }>;
  requireAccount: MiddlewareHandler<{ Variables: AccountVars }>;
};
