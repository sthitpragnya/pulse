// A database connection that goes silent: open, but nothing comes back, as after a failover or a dropped NAT entry.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createDb, type Db } from '../../src/lib/db.ts';
import { createWorker } from '../../src/worker/run.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { alerting, fakeMessenger, sendDeps } from '../pipeline/delivery.ts';
import { world } from '../pipeline/world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
let end = async () => {};
afterEach(async () => {
  await end();
  vi.restoreAllMocks();
});

const LIMIT = 1500;
/** The test's database behind a proxy. `silence()`: from now on neither side of the open connections hears the other, not even its end. */
async function behind(limit?: number) {
  const { hostname, port } = new URL(t.appUrl);
  const pairs = new Set<[Socket, Socket]>();
  const silent = new Set<[Socket, Socket]>();
  const server = createServer((from) => {
    const to = connect(Number(port), hostname);
    const pair: [Socket, Socket] = [from, to];
    pairs.add(pair);
    from.pipe(to).pipe(from);
    for (const s of pair) s.on('error', () => {}).on('close', () => !silent.has(pair) && pair.forEach((other) => other.destroy()));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = new URL(t.appUrl);
  url.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const db = createDb(url.href, limit === undefined ? undefined : { queryMs: limit });
  end = async () => {
    for (const pair of pairs) for (const s of pair) s.destroy();
    await db.close();
    server.close();
  };
  const silence = () => {
    for (const pair of pairs) {
      silent.add(pair);
      for (const s of pair) s.unpipe().resume();
    }
  };
  return { db, silence };
}
const pid = (db: Db) => db.asPlatform(async (tx) => (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]!.pid);

it('gives up on a query that never answers, once, and never uses its connection again', async () => {
  const { db, silence } = await behind(LIMIT);
  const first = await pid(db);
  expect(await pid(db)).toBe(first);
  const started = performance.now();
  let after: unknown;
  const failed = db.asPlatform(async (tx) => {
    await tx.query('SELECT 1');
    silence();
    // A caller that carries on after the failure fails at once: nothing more is sent.
    await tx.query('SELECT 2').catch(() => {});
    after = await tx.query('SELECT 3').catch((error) => error);
  });
  await expect(failed).rejects.toThrow(/database did not answer within 1.5 s/);
  expect(after).toMatchObject({ code: 'DB_TIMEOUT' });
  expect(performance.now() - started, 'no second wait for a ROLLBACK').toBeLessThan(LIMIT * 1.8);
  expect(await pid(db)).not.toBe(first);
});

it('has the server end a slow query, and keeps that connection', async () => {
  const { db } = await behind(LIMIT);
  const first = await pid(db);
  await expect(db.asPlatform((tx) => tx.query('SELECT pg_sleep(20)'))).rejects.toMatchObject({ code: '57014' });
  expect(await pid(db)).toBe(first);
});

it('frees the locks of a transaction whose connection went silent', async () => {
  const { db, silence } = await behind(LIMIT);
  const w = await world(t);
  const lock = 'SELECT FROM orgs FOR UPDATE';
  let next: Promise<unknown[]> | undefined;
  const stuck = db.asOrg(w.org, async (tx) => {
    await tx.query(lock);
    silence();
    next = db.asOrg(w.org, (other) => other.query(lock)); // on a new connection, which works
    await tx.query('SELECT 1');
  });
  await expect(stuck).rejects.toMatchObject({ code: 'DB_TIMEOUT' });
  expect(await next).toHaveLength(1);
});

it('does not stop the worker: later ticks end, and an alert goes out', async () => {
  const errors: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line) => void errors.push(String(line)));
  const w = await world(t);
  const m = await alerting(t, w, { nextRunAt: null });
  const { db, silence } = await behind(LIMIT);
  const f = fakeMessenger();
  // The round's first query never gets its answer. Known by its text: fetches and the clean-up open connections beside it.
  let quiet = false;
  const deps = sendDeps(
    { ...db, asPlatform: (fn) => db.asPlatform((tx) => fn({
      query(sql, params) {
        if (!quiet && sql.includes('array_agg(metric_id)')) {
          quiet = true;
          silence();
        }
        return tx.query(sql, params);
      },
    })) },
    f.messenger,
  );
  const worker = createWorker(deps);
  const now = new Date();
  await m.fire(now);
  await worker.tick(now);
  expect(quiet).toBe(true);
  await worker.tick(new Date(now.getTime() + 15_000));
  expect(f.calls.some((c) => JSON.stringify(c.msg).includes(`${m.name} is 600`))).toBe(true);
  // One line for each step that was cut off: the fetches and the clean-up run beside the round.
  const cutOff = errors.map((e) => JSON.parse(e)).filter((e) => /database did not answer/.test(e.error?.message));
  expect(cutOff.map((e) => e.step)).toContain('stale');
  expect(new Set(cutOff.map((e) => e.step)).size).toBe(cutOff.length);
  await worker.stop();
}, 30_000);

it('allows honest work its time: a query of ten seconds', async () => {
  const { db } = await behind();
  await db.asPlatform((tx) => tx.query('SELECT pg_sleep(10)'));
  const [row] = await db.asPlatform((tx) => tx.query<{ s: string; i: string }>(
    `SELECT current_setting('statement_timeout') AS s, current_setting('idle_in_transaction_session_timeout') AS i`));
  expect(row).toEqual({ s: '20s', i: '15s' });
}, 20_000);
