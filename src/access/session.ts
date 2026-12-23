import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { ApiError, Forbidden } from '../contracts/access.ts';
import type { AccountVars, PersonVars, Session } from '../contracts/session.ts';
import type { Db, Tx } from '../lib/db.ts';
import type { Env } from '../lib/env.ts';

const HOURS_12 = 12 * 60 * 60;

export const newToken = () => randomBytes(32).toString('base64url');
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** `__Host-` keeps a subdomain or plain http from planting the cookie; it needs Secure, so not in local development. */
const cookieName = (env: Env, name: string) => (env.production ? `__Host-${name}` : name);
export const cookies = {
  set: (c: Context, env: Env, name: string, value: string, maxAge: number) =>
    setCookie(c, cookieName(env, name), value, { httpOnly: true, sameSite: 'Lax', secure: env.production, path: '/', maxAge }),
  get: (c: Context, env: Env, name: string) => getCookie(c, cookieName(env, name)),
  delete: (c: Context, env: Env, name: string) => void deleteCookie(c, cookieName(env, name), { path: '/', secure: env.production }),
};
const COOKIE = 'pulse_session';

function checkOrigin(c: Context, env: Env) {
  const origin = c.req.header('origin');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && origin !== undefined && origin !== env.baseUrl) throw new Forbidden();
}
/** For public routes; the two session middlewares check the origin themselves (R49). */
export const sameOrigin = (env: Env) =>
  createMiddleware(async (c, next) => {
    checkOrigin(c, env);
    await next();
  });

/** The signed-in session, or undefined. A person who is no longer active counts as no person. */
export async function currentSession(db: Db, env: Env, c: Context): Promise<AccountVars | undefined> {
  const token = cookies.get(c, env, COOKIE);
  if (!token) return undefined;
  const [row] = await db.asPlatform((tx) =>
    tx.query<AccountVars>(
      `SELECT s.account_id AS "accountId", p.id AS "personId", p.org_id AS "orgId"
       FROM sessions s LEFT JOIN persons p ON p.id = s.person_id AND p.status = 'active'
       WHERE s.token_hash = $1 AND s.expires_at > clock_timestamp()`,
      [sha256(token)],
    ),
  );
  return row;
}

/**
 * Signs the account in, inside the caller's asPlatform transaction, replacing whatever session the browser had.
 * The organization is `personId`, or else one of the account's active memberships.
 */
export async function startSession(tx: Tx, env: Env, c: Context, accountId: string, personId: string | null = null) {
  const old = cookies.get(c, env, COOKIE);
  if (old) await tx.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(old)]);
  if (!personId) {
    const [person] = await tx.query<{ id: string }>(
      "SELECT id FROM persons WHERE account_id = $1 AND status = 'active' ORDER BY id LIMIT 1",
      [accountId],
    );
    personId = person?.id ?? null;
  }
  const token = newToken();
  await tx.query(
    'INSERT INTO sessions (token_hash, account_id, person_id, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4))',
    [sha256(token), accountId, personId, HOURS_12],
  );
  cookies.set(c, env, COOKIE, token, HOURS_12);
}

/** Points the current session at a person of its own account. False when that is not an active membership. */
export async function switchSession(tx: Tx, env: Env, c: Context, orgId: string): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE sessions s SET person_id = p.id FROM persons p
     WHERE s.token_hash = $1 AND p.account_id = s.account_id AND p.org_id = $2 AND p.status = 'active'
     RETURNING s.id`,
    [sha256(cookies.get(c, env, COOKIE) ?? ''), orgId],
  );
  return rows.length > 0;
}

export async function endSession(db: Db, env: Env, c: Context) {
  const token = cookies.get(c, env, COOKIE);
  if (token) await db.asPlatform((tx) => tx.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]));
  cookies.delete(c, env, COOKIE);
}

export function createSession({ db, env }: { db: Db; env: Env }): Session {
  async function signedIn(c: Context) {
    checkOrigin(c, env);
    const session = await currentSession(db, env, c);
    if (!session) throw new ApiError('unauthenticated');
    return session;
  }
  return {
    requireAccount: createMiddleware<{ Variables: AccountVars }>(async (c, next) => {
      const s = await signedIn(c);
      c.set('accountId', s.accountId);
      c.set('personId', s.personId);
      c.set('orgId', s.orgId);
      await next();
    }),
    requirePerson: createMiddleware<{ Variables: PersonVars }>(async (c, next) => {
      const s = await signedIn(c);
      if (!s.personId || !s.orgId) throw new ApiError('unauthenticated');
      c.set('accountId', s.accountId);
      c.set('personId', s.personId);
      c.set('orgId', s.orgId);
      await next();
    }),
  };
}
