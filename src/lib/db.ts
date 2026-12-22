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

export function createDb(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 10_000 });
  // Without a listener a dropped connection ends the process.
  pool.on('error', (error) => log.error('idle database connection failed', { error }));
  const ignore = () => {}; // the next query on the connection reports the failure

  async function run<T>(role: Role, setting: [string, string] | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    client.on('error', ignore);
    let open = true;
    let broken = false;
    const tx: Tx = {
      async query<R>(sql: string, params?: unknown[]) {
        // A tx kept past its transaction would run on someone else's.
        if (!open) throw new Error('transaction has ended');
        // The extended protocol takes one statement per call, so no 'COMMIT; SET ...' can slip through.
        return (await client.query({ text: sql, values: params, queryMode: 'extended' } as pg.QueryConfig)).rows as R[];
      },
    };
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${role}`);
      if (setting) await client.query('SELECT set_config($1, $2, true)', setting);
      const result = await fn(tx);
      open = false;
      // COMMIT of a failed transaction rolls back without an error: fn swallowed a query error.
      if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error('transaction was rolled back');
      return result;
    } catch (error) {
      open = false;
      await client.query('ROLLBACK').catch(() => (broken = true));
      throw error;
    } finally {
      client.off('error', ignore);
      client.release(broken);
    }
  }

  return {
    asPerson: (personId, fn) => run('pulse_user', ['pulse.person_id', personId], fn),
    asOrg: (orgId, fn) => run('pulse_org', ['pulse.org_id', orgId], fn),
    asPlatform: (fn) => run('pulse_platform', null, fn),
    close: () => pool.end(),
  };
}
