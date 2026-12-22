import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import ipaddr from 'ipaddr.js';
import { ApiError } from '../contracts/access.ts';
import type { Db, Tx } from '../lib/db.ts';
import { sha256 } from './session.ts';

/** What is counted: how many of each kind, within how many minutes (R69, R83). */
const LIMITS = {
  login_pair: [10, 15], // one email from one address
  login_email: [100, 15],
  login_ip: [50, 15],
  mail_signup: [5, 60], // apart, so a stranger's sign-ups cannot use up someone's password resets
  mail_forgot: [5, 60],
  mail_ip: [20, 60], // both together
  token_ip: [30, 15], // tries with a link's token: confirm, reset, accept
  invite_email: [5, 24 * 60], // one email in one organization
  invite_org: [200, 24 * 60],
} as const;
type Counted = [keyof typeof LIMITS, string];

/**
 * The caller's address (R60): the socket's, or behind n proxies the nth entry from the right of X-Forwarded-For.
 * A port is dropped, and an IPv6 caller is its /64, which one machine can change within at will (R83).
 */
export function callerAddress(c: Context, proxyHops: number): string {
  const forwarded = proxyHops ? c.req.header('x-forwarded-for')?.split(',').at(-proxyHops)?.trim() : undefined;
  const raw = forwarded || getConnInfo(c).remote.address || 'unknown';
  const address = /^\[(.*)\](:\d+)?$/.exec(raw)?.[1] ?? /^([\d.]+):\d+$/.exec(raw)?.[1] ?? raw;
  if (!ipaddr.isValid(address)) return address;
  const ip = ipaddr.process(address); // an IPv4 address written as IPv6 becomes IPv4 again
  return 'parts' in ip ? `${ip.parts.slice(0, 4).join(':')}/64` : ip.toString();
}

export const loginKeys = (email: string, address: string): Counted[] => [
  // The order is the lock order: the same for every request, so two cannot wait for each other.
  ['login_pair', `${sha256(email)}:${sha256(address)}`],
  ['login_email', sha256(email)],
  ['login_ip', sha256(address)],
];
export const mailKeys = (kind: 'mail_signup' | 'mail_forgot', email: string, address: string): Counted[] => [
  [kind, sha256(email)],
  ['mail_ip', sha256(address)],
];
export const tokenKeys = (address: string): Counted[] => [['token_ip', sha256(address)]];
export const inviteKeys = (orgId: string, email: string): Counted[] => [
  ['invite_email', sha256(`${orgId} ${email}`)],
  ['invite_org', sha256(orgId)],
];

/**
 * Counts before the thing is done, so simultaneous requests cannot all slip under a limit; throws rate_limited when one
 * is reached. Returns what takes the count back.
 */
export async function count(db: Db, keys: Counted[]) {
  await prune(db);
  const at = await db.asPlatform(async (tx) => {
    let created = '';
    for (const [kind, key] of keys) {
      const [limit, minutes] = LIMITS[kind];
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [kind + key]);
      const [row] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM auth_attempts
         WHERE kind = $1 AND key_hash = $2 AND created_at > clock_timestamp() - make_interval(mins => $3)`,
        [kind, key, minutes],
      );
      if (row!.n >= limit) throw new ApiError('rate_limited');
    }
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

/** A completed password reset lifts the email's sign-in limits. */
export async function clearLogins(tx: Tx, email: string) {
  await tx.query("DELETE FROM auth_attempts WHERE kind = 'login_email' AND key_hash = $1", [sha256(email)]);
  await tx.query("DELETE FROM auth_attempts WHERE kind = 'login_pair' AND key_hash LIKE $1", [`${sha256(email)}:%`]);
}

// shortcut: scans three tables on each counted request; move to a worker job if they grow large.
async function prune(db: Db) {
  await db.asPlatform(async (tx) => {
    await tx.query("DELETE FROM auth_attempts WHERE created_at < now() - interval '1 day'");
    await tx.query('DELETE FROM sessions WHERE expires_at <= now()');
    await tx.query('DELETE FROM account_tokens WHERE expires_at <= now()');
  });
}
