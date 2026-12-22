import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, Hono } from 'hono';
import { ApiError, NotFound, parseBody, reply } from '../contracts/access.ts';
import { api } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { paths, resetLink, verifyLink } from '../contracts/paths.ts';
import type { Tx } from '../lib/db.ts';
import { log } from '../lib/log.ts';
import { checkStrength, hashPassword, verifyPassword } from './passwords.ts';
import { endSession, newToken, sameOrigin, sha256, startSession } from './session.ts';

const WINDOW_MINUTES = 15;
const LIMITS = { login_email: 10, login_ip: 50 };

/** The caller's address (R60): the socket's, or behind n proxies the nth entry from the right of X-Forwarded-For. */
function callerAddress(c: Context, proxyHops: number): string {
  const forwarded = proxyHops ? c.req.header('x-forwarded-for')?.split(',').at(-proxyHops)?.trim() : undefined;
  return forwarded || getConnInfo(c).remote.address || 'unknown';
}

/**
 * Counts a sign-in before the password is looked at, so concurrent guesses cannot all slip under the limit.
 * Returns what takes the count back after a success.
 */
async function countAttempt(deps: AppDeps, email: string, address: string) {
  const keys = [
    ['login_email', sha256(email)],
    ['login_ip', sha256(address)],
  ] as const;
  const at = await deps.db.asPlatform(async (tx) => {
    for (const [kind, key] of keys) {
      // Always the email first, so two requests cannot wait for each other.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [kind + key]);
      await tx.query(
        'DELETE FROM auth_attempts WHERE kind = $1 AND key_hash = $2 AND created_at <= clock_timestamp() - make_interval(mins => $3)',
        [kind, key, WINDOW_MINUTES],
      );
      const [row] = await tx.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM auth_attempts WHERE kind = $1 AND key_hash = $2',
        [kind, key],
      );
      if (row!.n >= LIMITS[kind]) throw new ApiError('rate_limited');
    }
    let created = '';
    for (const [kind, key] of keys) {
      const [row] = await tx.query<{ at: string }>(
        'INSERT INTO auth_attempts (kind, key_hash) VALUES ($1, $2) RETURNING created_at::text AS at',
        [kind, key],
      );
      created = row!.at;
    }
    return created;
  });
  return async (tx: Tx) => {
    for (const [kind, key] of keys) {
      await tx.query('DELETE FROM auth_attempts WHERE kind = $1 AND key_hash = $2 AND created_at = $3', [kind, key, at]);
    }
  };
}

export function accountRoutes(app: Hono, deps: AppDeps) {
  const { db, env, mailer } = deps;
  const origin = sameOrigin(env);
  // Not awaited: the reply must not take longer because there was someone to write to.
  const send = (to: string, subject: string, text: string) =>
    void mailer.send(to, subject, text).catch((error) => log.error('mail not sent', { error }));

  app.post('/auth/signup', origin, async (c) => {
    const { email, name, password } = await parseBody(c, api['POST /auth/signup'].request);
    checkStrength(password);
    const hash = await hashPassword(password);
    const token = newToken();
    const created = await db.asPlatform(async (tx) => {
      // An unconfirmed account takes the new name and password, and its old link dies (R59). A confirmed one is
      // left alone; the statements after run either way, so both cases do the same work.
      const [account] = await tx.query<{ id: string }>(
        `INSERT INTO accounts AS a (email, name, password_hash) VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE SET name = excluded.name, password_hash = excluded.password_hash
           WHERE a.email_verified_at IS NULL
         RETURNING id`,
        [email, name, hash],
      );
      const id = account?.id ?? null;
      await tx.query("DELETE FROM account_tokens WHERE account_id = $1 AND purpose = 'verify'", [id]);
      await tx.query(
        `INSERT INTO account_tokens (token_hash, account_id, purpose, expires_at)
         SELECT $1, $2::uuid, 'verify', now() + interval '24 hours' WHERE $2::uuid IS NOT NULL`,
        [sha256(token), id],
      );
      return !!id;
    });
    if (created) send(email, 'Confirm your email', `Confirm your Pulse account within 24 hours:\n${verifyLink(env.baseUrl, token)}\n`);
    else send(email, 'You already have an account', `Someone signed up with this address. To set a new password:\n${env.baseUrl}${paths.forgot}\n`);
    return reply(c, 'POST /auth/signup', {});
  });

  app.post('/auth/verify', origin, async (c) => {
    const { token, password } = await parseBody(c, api['POST /auth/verify'].request);
    const [account] = await db.asPlatform((tx) =>
      tx.query<{ password_hash: string | null }>(
        `SELECT a.password_hash FROM account_tokens t JOIN accounts a ON a.id = t.account_id
         WHERE t.token_hash = $1 AND t.purpose = 'verify' AND t.used_at IS NULL AND t.expires_at > clock_timestamp()`,
        [sha256(token)],
      ),
    );
    // The link alone is not enough: somebody else may have chosen the password (R52).
    if (!account || !(await verifyPassword(password, account.password_hash))) throw new ApiError('invalid');
    await db.asPlatform(async (tx) => {
      const accountId = await useToken(tx, token, 'verify');
      await tx.query('UPDATE accounts SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [accountId]);
    });
    return reply(c, 'POST /auth/verify', {});
  });

  app.post('/auth/login', origin, async (c) => {
    const { email, password } = await parseBody(c, api['POST /auth/login'].request);
    const address = email.trim().toLowerCase();
    const forget = await countAttempt(deps, address, callerAddress(c, env.proxyHops));
    const [account] = await db.asPlatform((tx) =>
      tx.query<{ id: string; password_hash: string | null; verified: boolean }>(
        'SELECT id, password_hash, email_verified_at IS NOT NULL AS verified FROM accounts WHERE email = $1',
        [address],
      ),
    );
    const right = await verifyPassword(password, account?.password_hash);
    // Thrown outside any transaction: the attempt is already committed (R53).
    if (!right || !account!.verified) throw new ApiError('unauthenticated');
    await db.asPlatform(async (tx) => {
      // A reset that finished while the hash ran has changed the password; its row lock makes this wait for it.
      const same = await tx.query('SELECT 1 FROM accounts WHERE id = $1 AND password_hash = $2 FOR SHARE', [
        account!.id,
        account!.password_hash,
      ]);
      if (!same.length) throw new ApiError('unauthenticated');
      await forget(tx);
      await startSession(tx, env, c, account!.id);
    });
    return reply(c, 'POST /auth/login', {});
  });

  app.post('/auth/logout', origin, async (c) => {
    await endSession(db, env, c);
    return reply(c, 'POST /auth/logout', {});
  });

  app.post('/auth/forgot', origin, async (c) => {
    const { email } = await parseBody(c, api['POST /auth/forgot'].request);
    const token = newToken();
    const rows = await db.asPlatform((tx) =>
      tx.query(
        `INSERT INTO account_tokens (token_hash, account_id, purpose, expires_at)
         SELECT $1, id, 'reset', now() + interval '1 hour' FROM accounts WHERE email = $2 RETURNING id`,
        [sha256(token), email],
      ),
    );
    if (rows.length) send(email, 'Reset your password', `Set a new Pulse password within 1 hour:\n${resetLink(env.baseUrl, token)}\n`);
    return reply(c, 'POST /auth/forgot', {});
  });

  app.post('/auth/reset', origin, async (c) => {
    const { token, password } = await parseBody(c, api['POST /auth/reset'].request);
    checkStrength(password);
    const hash = await hashPassword(password);
    await db.asPlatform(async (tx) => {
      const accountId = await useToken(tx, token, 'reset');
      // The link proves the address, so this also confirms it.
      await tx.query('UPDATE accounts SET password_hash = $2, email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [
        accountId,
        hash,
      ]);
      await tx.query('DELETE FROM sessions WHERE account_id = $1', [accountId]);
      await tx.query('DELETE FROM account_tokens WHERE account_id = $1 AND used_at IS NULL', [accountId]);
    });
    return reply(c, 'POST /auth/reset', {});
  });

  app.get('/auth/dev', async (c) => {
    if (!env.devLogin || env.production) throw new NotFound();
    await db.asPlatform(async (tx) => {
      const [account] = await tx.query<{ id: string }>(
        'SELECT id FROM accounts WHERE email = $1 AND email_verified_at IS NOT NULL',
        [(c.req.query('email') ?? '').toLowerCase()],
      );
      if (!account) throw new NotFound();
      await startSession(tx, env, c, account.id);
    });
    return c.redirect(`${env.baseUrl}${paths.home}`);
  });
}

/** Single use: one UPDATE takes the token, so of two requests only one gets the account. */
async function useToken(tx: Tx, token: string, purpose: 'verify' | 'reset'): Promise<string> {
  const [row] = await tx.query<{ account_id: string }>(
    `UPDATE account_tokens SET used_at = now()
     WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > clock_timestamp()
     RETURNING account_id`,
    [sha256(token), purpose],
  );
  if (!row) throw new ApiError('invalid');
  return row.account_id;
}
