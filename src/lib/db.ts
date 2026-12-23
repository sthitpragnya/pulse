import pg from 'pg';
import { log } from './log.ts';

export type Tx = { query<T>(sql: string, params?: unknown[]): Promise<T[]> };
export interface Db {
  asPerson<T>(personId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  asOrg<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  asPlatform<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// numeric (1700) as a number. date (1082) as its text, YYYY-MM-DD: a Date would shift it by the local time zone.
pg.types.setTypeParser(1700, Number);
pg.types.setTypeParser(1082, (text) => text);

/** A `time` column as the contracts write it: the database gives seconds, too. */
export const hhmm = (time: string): string => time.slice(0, 5);

type Role = 'pulse_user' | 'pulse_org' | 'pulse_platform';

// R103. The places add up to the pool, so whoever has one never waits for a connection. asPlatform has places of its
// own because it may run inside asOrg; nothing else may nest, or a full share would wait for itself.
const PER_ORG = 12; // with 9, corrections of Ask's bookings wait so long that a burst of questions reaches the monthly cap
const ALL_ORGS = 30;
const PLATFORM = 10;
const WAIT_MS = 10_000;

// The longest honest query seen took 7 s: the clean-up of 60 overdue days of a value a minute. A round of the worker that
// meets a silent connection must still end within the minute.
const QUERY_MS = 25_000;

/** No place became free in time: too much is going on at once. */
export class Busy extends Error {}

/** Runs `fn` when fewer than `max` run under this key, first come, first served. */
function createShares() {
  const shares = new Map<string, { used: number; waiting: (() => void)[] }>();
  return async function within<T>(key: string, max: number, fn: () => Promise<T>): Promise<T> {
    const share = shares.get(key) ?? { used: 0, waiting: [] };
    shares.set(key, share);
    if (share.used < max) share.used++;
    else
      await new Promise<void>((resolve, reject) => {
        const go = () => (clearTimeout(timer), resolve());
        const timer = setTimeout(() => {
          share.waiting.splice(share.waiting.indexOf(go), 1);
          reject(new Busy('no database connection became free'));
        }, WAIT_MS);
        share.waiting.push(go);
      });
    try {
      return await fn();
    } finally {
      const next = share.waiting.shift();
      if (next) next(); // it takes over this place
      else if (--share.used === 0) shares.delete(key);
    }
  };
}

export function createDb(url: string, { queryMs = QUERY_MS } = {}): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: ALL_ORGS + PLATFORM,
    connectionTimeoutMillis: 10_000,
    // The server ends a slow query or a wait for a lock first, which keeps the connection. The limit on this side is for
    // a connection that went silent; the server then ends its transaction, whose locks others wait for.
    query_timeout: queryMs,
    statement_timeout: queryMs * 0.8,
    idle_in_transaction_session_timeout: queryMs * 0.6,
  });
  const within = createShares();
  // Without a listener a dropped connection ends the process.
  pool.on('error', (error) => log.error('idle database connection failed', { error }));
  const ignore = () => {}; // the next query on the connection reports the failure

  async function run<T>(role: Role, setting: [string, string] | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    client.on('error', ignore);
    let open = true;
    let broken = false;
    let silent: Error | undefined;
    /** Nothing is sent after a query that got no answer: it would wait as long again. */
    const send = async (query: string | pg.QueryConfig, values?: unknown[]) => {
      if (silent) throw silent;
      try {
        return await client.query(query as string, values);
      } catch (error) {
        if ((error as Error).message !== 'Query read timeout') throw error;
        const message = `the database did not answer within ${queryMs / 1000} s; the connection is given up`;
        throw (silent = Object.assign(new Error(message), { code: 'DB_TIMEOUT' }));
      }
    };
    const tx: Tx = {
      async query<R>(sql: string, params?: unknown[]) {
        // A tx kept past its transaction would run on someone else's.
        if (!open) throw new Error('transaction has ended');
        // The extended protocol takes one statement per call, so no 'COMMIT; SET ...' can slip through.
        return (await send({ text: sql, values: params, queryMode: 'extended' } as pg.QueryConfig)).rows as R[];
      },
    };
    try {
      await send('BEGIN');
      await send(`SET LOCAL ROLE ${role}`);
      if (setting) await send('SELECT set_config($1, $2, true)', setting);
      const result = await fn(tx);
      open = false;
      // COMMIT of a failed transaction rolls back without an error: fn swallowed a query error.
      if ((await send('COMMIT')).command !== 'COMMIT') throw new Error('transaction was rolled back');
      return result;
    } catch (error) {
      open = false;
      await send('ROLLBACK').catch(() => (broken = true));
      throw error;
    } finally {
      client.off('error', ignore);
      client.release(broken);
    }
  }

  const asPlatform: Db['asPlatform'] = (fn) => within('platform', PLATFORM, () => run('pulse_platform', null, fn));
  const inOrg = <T>(org: string, fn: () => Promise<T>) => within(org, PER_ORG, () => within('orgs', ALL_ORGS, fn));

  const orgs = new Map<string, string>(); // by person, who never changes organization
  async function orgOf(personId: string): Promise<string> {
    const known = orgs.get(personId);
    if (known) return known;
    const [person] = await asPlatform((tx) => tx.query<{ org: string }>('SELECT org_id AS org FROM persons WHERE id = $1', [personId]));
    if (person) orgs.set(personId, person.org);
    return person?.org ?? personId;
  }

  return {
    asPerson: async (personId, fn) =>
      inOrg(await orgOf(personId), () => run('pulse_user', ['pulse.person_id', personId], fn)),
    asOrg: (orgId, fn) => inOrg(orgId, () => run('pulse_org', ['pulse.org_id', orgId], fn)),
    asPlatform,
    close: () => pool.end(),
  };
}
