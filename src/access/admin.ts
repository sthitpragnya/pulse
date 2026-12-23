import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { type ApiError, NotFound, requireAdmin } from '../contracts/access.ts';
import { pathId } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { PersonVars } from '../contracts/session.ts';
import type { Tx } from '../lib/db.ts';

type Ctx = Context<{ Variables: PersonVars }>;

// Looked up per request: Foundation's tests build the app without a session.
export const signedIn = (deps: AppDeps) =>
  createMiddleware<{ Variables: PersonVars }>((c, next) => deps.session.requirePerson(c, next));

/**
 * Runs an admin route in one transaction. Changes in an organization go one after another, and the role is checked
 * once it is their turn: what `fn` reads stays true, and an admin demoted a moment ago changes nothing more.
 */
export const asAdmin = <T>({ db }: AppDeps, c: Ctx, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  db.asOrg(c.var.orgId, async (tx) => {
    // The lock app.lock_org takes, so accepting an invitation waits too.
    if (c.req.method !== 'GET') await tx.query('SELECT FROM orgs WHERE id = app.current_org() FOR NO KEY UPDATE');
    await requireAdmin(tx, c.var.personId);
    return fn(tx);
  });

/** The id in the path. */
export function target(c: Ctx): string {
  const id = pathId.safeParse(c.req.param('id'));
  if (!id.success) throw new NotFound();
  return id.data;
}

/** For `.catch` on one query: answers the Postgres errors it is expected to raise, by code. */
export const refuse = (answers: Record<string, ApiError>) => (error: unknown): never => {
  throw answers[(error as { code?: string }).code ?? ''] ?? error;
};
