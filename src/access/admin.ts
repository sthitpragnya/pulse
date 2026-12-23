import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { limitWait, NotFound, requireAdmin, tooBusy } from '../contracts/access.ts';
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
  db
    .asOrg(c.var.orgId, async (tx) => {
      if (c.req.method !== 'GET') {
        await limitWait(tx);
        // The lock app.lock_org takes, so accepting an invitation waits too.
        await tx.query('SELECT FROM orgs WHERE id = app.current_org() FOR NO KEY UPDATE');
      }
      await requireAdmin(tx, c.var.personId);
      return fn(tx);
    })
    .catch(tooBusy);

/** The id in the path. */
export function target(c: Ctx): string {
  const id = pathId.safeParse(c.req.param('id'));
  if (!id.success) throw new NotFound();
  return id.data;
}
