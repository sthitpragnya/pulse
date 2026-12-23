// R94: what a save does to a metric's history, and to a fetch that is still running.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectors, createFetchSource } from '../../src/connectors/registry.ts';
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

const env = () =>
  loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY });

async function call(method: string, path: string, body?: unknown) {
  const { app } = testApp({ as: admin, db: t.db, env: env() });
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

const DAY = 86_400_000;

/** A metric with a point, a daily total, an open and a resolved alert, and a fetch that succeeded. */
async function running(over: object = {}) {
  const id = await metric({ rules: [{ kind: 'stale', staleMinutes: 60 }], ...over });
  await point(id, '2026-03-08 00:00', 'America/Los_Angeles', 1);
  await point(id, '2026-11-02 13:30', 'UTC', 2);
  await sql(`INSERT INTO rollups_daily (org_id, metric_id, day, avg, sum, last, min, max, count)
    VALUES ('${ids.org}', '${id}', '2026-03-08', 1, 1, 1, 1, 1, 1)`);
  await sql(`INSERT INTO alerts (org_id, rule_id, state) SELECT '${ids.org}', id, state FROM rules,
    unnest(ARRAY['firing', 'resolved']) AS state WHERE metric_id = '${id}'`);
  await sql(`UPDATE metric_sources SET last_success_at = now(), created_at = now() - interval '90 days',
    next_run_at = now() + interval '1 day' WHERE metric_id = '${id}'`);
  return id;
}
const kept = async (id: string) =>
  (
    await sql(`SELECT
      (SELECT count(*) FROM datapoints WHERE metric_id = '${id}')::int AS points,
      (SELECT count(*) FROM rollups_daily WHERE metric_id = '${id}')::int AS totals,
      (SELECT coalesce(string_agg(a.state, ',' ORDER BY a.state), '') FROM alerts a JOIN rules r ON r.id = a.rule_id
        WHERE r.metric_id = '${id}') AS alerts,
      s.last_success_at IS NULL AS "noSuccess", s.created_at > now() - interval '1 minute' AS restarted,
      s.next_run_at <= now() AS due FROM metric_sources s WHERE s.metric_id = '${id}'`)
  )[0];
const ALL = { points: 2, totals: 1, alerts: 'firing,resolved', noSuccess: false, restarted: false, due: false };
// a stale rule counts from the last success, or else from the source's created_at
const NONE = { points: 0, totals: 0, alerts: 'resolved', noSuccess: true, restarted: true, due: true };

describe('a new time zone (R94)', () => {
  it.each(['day', 'week'])('restarts the history of a %s metric', async (grain) => {
    const id = await running({ grain });
    await patch(id, { timeZone: 'Asia/Kolkata' });
    expect(await kept(id)).toEqual(NONE);
  });

  it.each([
    ['day', true],
    ['instant', false],
  ])('is audited with both zones, and for a %s metric with historyRestarted %s', async (grain, historyRestarted) => {
    const id = await metric({ grain });
    await patch(id, { timeZone: 'Asia/Kolkata' });
    const [entry] = await sql(`SELECT detail FROM audit_log WHERE action = 'metric.update' AND target = '${id}'`);
    expect(entry.detail).toMatchObject({ timeZone: 'Asia/Kolkata', oldTimeZone: 'America/Los_Angeles', historyRestarted });
  });

  it('is not the zone the metric already has, and a rename deletes nothing', async () => {
    const id = await running();
    await patch(id, { name: `Renamed ${randomUUID()}`, timeZone: 'America/Los_Angeles' });
    expect(await kept(id)).toEqual(ALL);
  });

  it('leaves the history of an instant metric', async () => {
    const id = await running({ grain: 'instant' });
    await patch(id, { timeZone: 'UTC' });
    expect((await kept(id)).points).toBe(2);
  });

  it('keeps one value a day from a tool that ignores {{from}} and always sends 20 days', async () => {
    const id = await running({ timeZone: 'UTC' });
    await patch(id, { timeZone: 'America/New_York' });
    const sent = Array.from({ length: 20 }, (_, i) => ({
      ts: new Date((Math.floor(Date.now() / DAY) - i) * DAY),
      value: 100,
    }));
    const spy = vi.spyOn(connectors.get('generic')!, 'fetch').mockResolvedValue(sent);
    const [{ id: sourceId }] = await sql(`SELECT id FROM metric_sources WHERE metric_id = '${id}'`);
    const source = createFetchSource(testApp({ db: t.db, env: env() }).deps);
    for (let fetch = 0; fetch < 2; fetch++) {
      for (const p of await source(ids.org, sourceId, { from: new Date(Date.now() - 7 * DAY), to: new Date() })) {
        await sql(`INSERT INTO datapoints (org_id, metric_id, ts, value)
          VALUES ('${ids.org}', '${id}', '${p.ts.toISOString()}', ${p.value})
          ON CONFLICT (metric_id, ts) DO UPDATE SET value = excluded.value`);
      }
    }
    spy.mockRestore();
    const [sum] = await sql(`SELECT count(*)::int AS n, sum(value) AS sum FROM datapoints WHERE metric_id = '${id}'`);
    expect(sum).toEqual({ n: 20, sum: 2000 });
  });

  it.each([
    [0, 0],
    [5, 5],
    [200, 30],
  ])('after %i days without a fetch, reads %i days further back', async (waited, further) => {
    const id = await metric();
    const [{ id: sourceId }] = await sql(
      `UPDATE metric_sources SET created_at = now() - interval '${waited} days' WHERE metric_id = '${id}' RETURNING id`,
    );
    const asked: number[] = [];
    const spy = vi.spyOn(connectors.get('generic')!, 'fetch').mockImplementation(async (_c, _k, _g, window) => {
      asked.push(window.from.getTime());
      return [];
    });
    const source = createFetchSource(testApp({ db: t.db, env: env() }).deps);
    const window = { from: new Date(Date.now() - 7 * DAY), to: new Date() };
    await source(ids.org, sourceId, window);
    await sql(`UPDATE metric_sources SET last_success_at = now() WHERE id = '${sourceId}'`);
    await source(ids.org, sourceId, window);
    spy.mockRestore();
    // the start of a local day, so up to 25 hours before
    expect(Math.floor((window.from.getTime() - asked[0]!) / DAY)).toBeGreaterThanOrEqual(further);
    expect(Math.floor((window.from.getTime() - asked[0]!) / DAY)).toBeLessThanOrEqual(further + 1);
    expect(window.from.getTime() - asked[1]!).toBeLessThan(2 * DAY);
  });

  it('fails a save that needs the zone when the key cannot be read, with nothing left unhandled', async () => {
    const id = await metric();
    await sql(`UPDATE connections SET kind = 'ga4', credentials_encrypted = '\\x00'
      WHERE id = (SELECT connection_id FROM metric_sources WHERE metric_id = '${id}')`);
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(20));
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listen);
    const saved = await call('PATCH', `/api/admin/metrics/${id}`, { config });
    await sleep(100);
    process.off('unhandledRejection', listen);
    spy.mockRestore();
    expect(saved).toMatchObject({ status: 400, json: { message: expect.stringContaining('could not be asked') } });
    expect(unhandled).toEqual([]);
    // a rename does not ask
    const renamed = await call('PATCH', `/api/admin/metrics/${id}`, { name: `Renamed ${randomUUID()}` });
    expect(renamed.json.metric.lastError).toBeNull();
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

it.each(['PATCH', 'POST'])('%s answers invalid when a label is deleted while it is attached', async (method) => {
  const id = await metric();
  const [{ connection_id: connectionId }] = await sql(`SELECT connection_id FROM metric_sources WHERE metric_id = '${id}'`);
  const [label] = await sql(`INSERT INTO labels (org_id, name) VALUES ('${ids.org}', '${randomUUID()}') RETURNING id`);
  const deleted = Promise.withResolvers<void>();
  const deleting = t.db.asOrg(ids.org, async (tx) => {
    await tx.query('DELETE FROM labels WHERE id = $1', [label.id]);
    deleted.resolve();
    await sleep(500);
  });
  await deleted.promise;
  const body = { name: `Labelled ${randomUUID()}`, labelIds: [label.id] };
  const res = await (method === 'PATCH'
    ? call('PATCH', `/api/admin/metrics/${id}`, body)
    : call('POST', '/api/admin/metrics', {
        ...body, unit: 'count', grain: 'day', rollup: 'sum', timeZone: 'UTC', connectionId, config, cadenceSeconds: 3600,
      }));
  await deleting;
  expect(res).toMatchObject({ status: 400, json: { error: 'invalid' } });
});
