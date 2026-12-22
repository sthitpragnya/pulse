// R94: what a save does to stored points, and to a fetch that is still running.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/lib/env.ts';
import { testApp, type SignedIn } from '../helpers/app.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { seedPersonas, type Personas } from '../helpers/seed.ts';

let t: TestDb;
let ids: Personas;
let admin: SignedIn;

beforeAll(async () => {
  t = await createTestDb();
  ids = await seedPersonas(t.db);
  await ownerQuery(t.ownerUrl, 'DELETE FROM metric_sources; DELETE FROM connections');
  admin = { accountId: ids.priya, personId: ids.priya, orgId: ids.org };
});
afterAll(async () => t?.drop());

async function call(method: string, path: string, body?: unknown) {
  const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY });
  const { app } = testApp({ as: admin, db: t.db, env });
  const res = await app.request(path, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  return { status: res.status, json: JSON.parse(await res.text()) };
}
const sql = async (query: string) => (await ownerQuery(t.ownerUrl, query)).rows;

const config = { method: 'GET', url: 'https://tool.test', headers: [], valuePath: 'a', timestampPath: 'at', combine: 'sum' };
const connect = async () =>
  (await call('POST', '/api/admin/connections', { kind: 'generic', name: 'G', credentials: { token: 'x' } })).json
    .connection.id as string;

async function metric(over: object = {}) {
  const res = await call('POST', '/api/admin/metrics', {
    name: `Zoned ${randomUUID()}`, unit: 'count', grain: 'day', rollup: 'sum', timeZone: 'America/Los_Angeles',
    settleMinutes: 480, connectionId: await connect(), config, cadenceSeconds: 3600, ...over,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.metric.id as string;
}
const patch = async (id: string, body: object) => {
  const res = await call('PATCH', `/api/admin/metrics/${id}`, body);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
};

/** Stores a point at a local reading; `read` is when it was read. */
const point = (id: string, local: string, zone: string, value: number, read = 'now()') =>
  sql(`INSERT INTO datapoints (org_id, metric_id, ts, value, created_at)
    VALUES ('${ids.org}', '${id}', timestamp '${local}' AT TIME ZONE '${zone}', ${value}, ${read})`);
const readings = async (id: string, zone: string) =>
  (
    await sql(`SELECT to_char(ts AT TIME ZONE '${zone}', 'YYYY-MM-DD HH24:MI') AS at, value FROM datapoints
      WHERE metric_id = '${id}' ORDER BY ts`)
  ).map((r) => [r.at, r.value]);

describe('a change of zone (R94)', () => {
  it('moves date-only points of a generic metric to the same date', async () => {
    const id = await metric();
    await point(id, '2026-03-08 00:00', 'America/Los_Angeles', 1);
    await point(id, '2026-11-01 00:00', 'America/Los_Angeles', 2);
    for (const zone of ['America/New_York', 'Asia/Kolkata', 'America/Los_Angeles']) {
      await patch(id, { timeZone: zone });
      expect(await readings(id, zone)).toEqual([
        ['2026-03-08 00:00', 1],
        ['2026-11-01 00:00', 2],
      ]);
    }
  });

  it('leaves real moments where they are', async () => {
    const id = await metric();
    await point(id, '2026-11-01 00:00', 'UTC', 1);
    await point(id, '2026-11-02 13:30', 'UTC', 2);
    await patch(id, { timeZone: 'Asia/Kolkata' });
    expect(await readings(id, 'UTC')).toEqual([
      ['2026-11-01 00:00', 1],
      ['2026-11-02 13:30', 2],
    ]);
  });

  it('moves the date of a day that starts at 01:00, both ways', async () => {
    const id = await metric({ timeZone: 'America/Santiago' });
    // 6 September 2026 has no midnight there
    await point(id, '2026-09-06 00:00', 'America/Santiago', 1);
    expect(await readings(id, 'America/Santiago')).toEqual([['2026-09-06 01:00', 1]]);
    await patch(id, { timeZone: 'UTC' });
    expect(await readings(id, 'UTC')).toEqual([['2026-09-06 00:00', 1]]);
    await patch(id, { timeZone: 'America/Santiago' });
    expect(await readings(id, 'America/Santiago')).toEqual([['2026-09-06 01:00', 1]]);
  });

  it.each(['day', 'week'])('deletes what was read before its %s had settled, after a move far east', async (grain) => {
    const id = await metric({ grain, rules: [{ kind: 'stale', staleMinutes: 60 }] });
    const local = async (ago: string) =>
      (await sql(`SELECT to_char(date_trunc('${grain}', (now() AT TIME ZONE 'America/Los_Angeles') - interval '${ago}'),
        'YYYY-MM-DD HH24:MI') AS at`))[0].at as string;
    const [old, short, open] = [await local('40 days'), await local('20 days'), await local('0 days')];
    const readAfterEnd = (day: string, after: string) =>
      `(timestamp '${day}' + interval '1 ${grain}' + interval '${after}') AT TIME ZONE 'America/Los_Angeles'`;
    await point(id, old, 'America/Los_Angeles', 1, readAfterEnd(old, '9 hours'));
    await point(id, short, 'America/Los_Angeles', 2, readAfterEnd(short, '1 hour'));
    await point(id, open, 'America/Los_Angeles', 3);
    await patch(id, { timeZone: 'Pacific/Auckland' });
    expect(await readings(id, 'Pacific/Auckland')).toEqual([[old, 1]]);
    expect((await sql(`SELECT next_run_at <= now() AS due FROM metric_sources WHERE metric_id = '${id}'`))[0].due).toBe(true);
  });

  it('leaves an instant metric alone', async () => {
    const id = await metric({ grain: 'instant' });
    await point(id, '2026-11-01 00:00', 'America/Los_Angeles', 1);
    await patch(id, { timeZone: 'UTC' });
    expect(await readings(id, 'America/Los_Angeles')).toEqual([['2026-11-01 00:00', 1]]);
  });
});

/** Pipeline's store(): the lease check that locks the source row, then the upsert of the points. */
async function store(sourceId: string, metricId: string, lease: Date, pause = 0) {
  return t.db.asOrg(ids.org, async (tx) => {
    const mine = await tx.query('SELECT 1 FROM metric_sources WHERE id = $1 AND lease_until = $2 FOR UPDATE', [
      sourceId,
      lease,
    ]);
    if (!mine.length) return false;
    await sleep(pause);
    await tx.query(
      `INSERT INTO datapoints (org_id, metric_id, ts, value, created_at)
       SELECT DISTINCT ON (t.ts) app.current_org(), $1::uuid, t.ts, t.value, $4::timestamptz
       FROM unnest($2::timestamptz[], $3::float8[]) WITH ORDINALITY AS t(ts, value, n)
       ORDER BY t.ts, t.n DESC
       ON CONFLICT (metric_id, ts) DO UPDATE SET value = excluded.value, created_at = excluded.created_at`,
      [metricId, [new Date('2026-10-01T07:00:00Z')], [99], new Date()],
    );
    await tx.query(
      `UPDATE metric_sources SET lease_until = NULL, next_run_at = now() + interval '1 hour' WHERE id = $1`,
      [sourceId],
    );
    return true;
  });
}

async function claimed(id: string) {
  const lease = new Date(Date.now() + 60_000);
  const [source] = await sql(
    `UPDATE metric_sources SET lease_until = '${lease.toISOString()}', next_run_at = now() - interval '1 second'
     WHERE metric_id = '${id}' RETURNING id`,
  );
  return { lease, sourceId: source.id as string };
}
const state = async (id: string) =>
  (await sql(`SELECT lease_until, next_run_at <= now() AS due FROM metric_sources WHERE metric_id = '${id}'`))[0];

const CHANGES: [string, () => Promise<object>][] = [
  ['configuration', async () => ({ config: { ...config, valuePath: 'b' } })],
  ['connection', async () => ({ connectionId: await connect(), timeZone: 'America/Los_Angeles' })],
  ['grain', async () => ({ grain: 'week', timeZone: 'America/Los_Angeles' })],
  ['zone', async () => ({ timeZone: 'UTC' })],
];

describe('a save during a fetch (R94)', () => {
  it.each(CHANGES)('of the %s drops the late result and keeps the refetch due', async (_, change) => {
    const id = await metric();
    const { sourceId, lease } = await claimed(id);
    await patch(id, await change());
    expect(await store(sourceId, id, lease)).toBe(false);
    expect(await readings(id, 'UTC')).toEqual([]);
    expect(await state(id)).toEqual({ lease_until: null, due: true });
  });

  it('of only the name leaves the fetch running', async () => {
    const id = await metric();
    const { sourceId, lease } = await claimed(id);
    await patch(id, { name: 'Renamed', timeZone: 'America/Los_Angeles' });
    expect(await store(sourceId, id, lease)).toBe(true);
  });

  it.each(CHANGES)('of the %s does not deadlock with a store running at once', async (_, change) => {
    const id = await metric();
    for (let round = 0; round < 3; round++) {
      const { sourceId, lease } = await claimed(id);
      const body = await change();
      const storing = store(sourceId, id, lease, 300);
      await sleep(100);
      const [stored] = await Promise.all([storing, patch(id, body)]);
      expect(stored).toBe(true);
    }
  });

  it('does not deadlock with removing the connection, or with archiving', async () => {
    for (let round = 0; round < 3; round++) {
      const id = await metric();
      const [source] = await sql(`SELECT connection_id FROM metric_sources WHERE metric_id = '${id}'`);
      const results = await Promise.all([
        call('PATCH', `/api/admin/metrics/${id}`, { timeZone: 'UTC' }),
        call('DELETE', `/api/admin/connections/${source.connection_id}`),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);

      const other = await metric();
      const { sourceId, lease } = await claimed(other);
      const storing = store(sourceId, other, lease, 300);
      await sleep(100);
      const archived = await Promise.all([
        storing,
        call('PATCH', `/api/admin/metrics/${other}`, { timeZone: 'UTC' }),
        call('DELETE', `/api/admin/metrics/${other}`),
      ]);
      expect([archived[1].status, archived[2].status]).toEqual([200, 200]);
    }
  });
});
