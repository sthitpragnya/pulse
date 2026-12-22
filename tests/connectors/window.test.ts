// R74, R75: a tool that honours {{from}} and {{to}} and groups by its own local period, end to end through the routes.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFetchSource } from '../../src/connectors/registry.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { testApp, type SignedIn } from '../helpers/app.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { seedPersonas, type Personas } from '../helpers/seed.ts';
import { serve } from './harness.ts';

const MINUTE = 60_000;
type By = 'hour' | 'day' | 'week';

/** The local reading of an instant as `YYYY-MM-DDTHH:MM`. */
const local = (t: number, zone: string) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }).format(t).replace(' ', 'T');

function label(t: number, zone: string, by: By): string {
  const reading = local(t, zone);
  if (by === 'hour') return `${reading.slice(0, 13)}:00`;
  if (by === 'day') return reading.slice(0, 10);
  const day = new Date(`${reading.slice(0, 10)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

let t: TestDb;
let ids: Personas;
let tool: Awaited<ReturnType<typeof serve>>;
let admin: SignedIn;
let held: (() => void)[] = [];

const env = () => ({
  ...loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY }),
  allowPrivateHosts: ['127.0.0.1'],
});

async function call(method: string, path: string, body: unknown) {
  const { app } = testApp({ as: admin, db: t.db, env: env() });
  const res = await app.request(path, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  return { status: res.status, json: JSON.parse(await res.text()) };
}

beforeAll(async () => {
  // One event every 10 minutes, counted by the tool's own local hour, day or week.
  tool = await serve((hit, res) => {
    const u = new URL(hit.url, 'http://x');
    const answer = () => {
      const [zone, by] = [u.searchParams.get('zone')!, u.searchParams.get('by') as By];
      const counts = new Map<string, number>();
      const to = Date.parse(u.searchParams.get('to')!);
      for (let e = Math.ceil(Date.parse(u.searchParams.get('from')!) / (10 * MINUTE)) * 10 * MINUTE; e < to; e += 10 * MINUTE)
        counts.set(label(e, zone, by), (counts.get(label(e, zone, by)) ?? 0) + 1);
      res.end(JSON.stringify({ data: [...counts].map(([at, count]) => ({ at, count })) }));
    };
    if (u.pathname === '/held') held.push(answer);
    else answer();
  });
  t = await createTestDb();
  ids = await seedPersonas(t.db);
  await ownerQuery(t.ownerUrl, 'DELETE FROM metric_sources; DELETE FROM connections');
  admin = { accountId: ids.priya, personId: ids.priya, orgId: ids.org };
});
afterAll(async () => {
  await tool?.close();
  await t?.drop();
});
beforeEach(() => void (tool.hits.length = 0));

const config = (zone: string, by: By, path = '/n') => ({
  method: 'GET' as const,
  url: `${tool.url(path)}?zone=${zone}&by=${by}&from={{from}}&to={{to}}`,
  headers: [],
  valuePath: 'data[*].count',
  timestampPath: 'data[*].at',
  combine: 'sum' as const,
});

const connect = async () =>
  (await call('POST', '/api/admin/connections', { kind: 'generic', name: 'Invented', credentials: { token: 'x' } })).json
    .connection.id as string;

let n = 0;
async function points(zone: string, grain: 'instant' | 'day' | 'week', by: By, from: string, to: string) {
  const res = await call('POST', '/api/admin/metrics', {
    name: `Windowed ${++n}`, unit: 'count', grain, rollup: 'sum', timeZone: zone, cadenceSeconds: 300,
    connectionId: await connect(), config: config(zone, by),
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  const [source] = (await ownerQuery(t.ownerUrl, `SELECT id FROM metric_sources WHERE metric_id = '${res.json.metric.id}'`)).rows;
  const got = await createFetchSource(testApp({ db: t.db, env: env() }).deps)(ids.org, source.id, {
    from: new Date(from),
    to: new Date(to),
  });
  return got.map((p) => [p.ts.toISOString(), p.value]);
}

const PER_HOUR = 6;
const day = (ts: string, hours = 24) => [ts, hours * PER_HOUR];

describe('the window starts at the start of its local period', () => {
  // The clocks go back in New York on 1 November 2026 and forward on 8 March: that day has 25 and 23 hours.
  it('counts whole days in New York, across both clock changes', async () => {
    expect(await points('America/New_York', 'day', 'day', '2026-11-01T17:00:00Z', '2026-11-03T05:00:00Z')).toEqual([
      day('2026-11-01T04:00:00.000Z', 25),
      day('2026-11-02T05:00:00.000Z'),
    ]);
    expect(await points('America/New_York', 'day', 'day', '2026-03-08T17:00:00Z', '2026-03-10T04:00:00Z')).toEqual([
      day('2026-03-08T05:00:00.000Z', 23),
      day('2026-03-09T04:00:00.000Z'),
    ]);
  });

  it.each([
    ['Asia/Kolkata', '2026-11-01T18:30:00.000Z', '2026-11-02T18:30:00.000Z'],
    ['UTC', '2026-11-02T00:00:00.000Z', '2026-11-03T00:00:00.000Z'],
  ])('counts whole days in %s', async (zone, start, end) => {
    const from = new Date(Date.parse(start) + 13 * 60 * MINUTE).toISOString();
    expect(await points(zone, 'day', 'day', from, end)).toEqual([day(start)]);
  });

  it.each([
    ['America/New_York', '2026-10-26T04:00:00.000Z', '2026-11-02T05:00:00.000Z', 7 * 24 + 1],
    ['Asia/Kolkata', '2026-10-25T18:30:00.000Z', '2026-11-01T18:30:00.000Z', 7 * 24],
    ['UTC', '2026-10-26T00:00:00.000Z', '2026-11-02T00:00:00.000Z', 7 * 24],
  ])('counts a whole week in %s', async (zone, start, end, hours) => {
    const from = new Date(Date.parse(end) - 40 * 60 * MINUTE).toISOString();
    expect(await points(zone, 'week', 'week', from, end)).toEqual([day(start, hours)]);
  });

  // Pipeline reads week metrics back over 15 days or more (R73): no limit may refuse that.
  it('takes a window of 15 days for a week metric', async () => {
    expect(await points('UTC', 'week', 'week', '2026-10-27T12:00:00Z', '2026-11-11T12:00:00Z')).toEqual([
      day('2026-10-26T00:00:00.000Z', 7 * 24),
      day('2026-11-02T00:00:00.000Z', 7 * 24),
      day('2026-11-09T00:00:00.000Z', 2 * 24 + 12),
    ]);
  });

  it.each([
    ['Asia/Kolkata', '2026-12-01T10:30:00.000Z'],
    ['America/New_York', '2026-12-01T10:00:00.000Z'],
  ])('counts whole hours of an instant metric in %s', async (zone, start) => {
    const at = (minutes: number) => new Date(Date.parse(start) + minutes * MINUTE).toISOString();
    expect(await points(zone, 'instant', 'hour', at(40), at(120))).toEqual([
      [start, PER_HOUR],
      [at(60), PER_HOUR],
    ]);
  });
});

describe('preview', () => {
  const preview = async (grain: string, timeZone?: string, path?: string) =>
    call('POST', '/api/admin/preview', {
      connectionId: await connect(), grain, rollup: 'sum', timeZone, config: config(timeZone ?? 'UTC', 'day', path),
    });
  const from = () => Date.parse(new URL(tool.hits.at(-1)!.url, 'http://x').searchParams.get('from')!);

  it.each([
    ['day', 1],
    ['week', 7],
  ])('of a %s metric starts with the last full period', async (grain, days) => {
    const res = await preview(grain, 'Asia/Kolkata');
    expect(res.json.ok, JSON.stringify(res.json)).toBe(true);
    expect(local(from(), 'Asia/Kolkata').slice(11)).toBe('00:00');
    const age = (Date.now() - from()) / 86_400_000;
    expect(age).toBeGreaterThanOrEqual(days);
    expect(age).toBeLessThan(2 * days);
  });

  it('needs a zone it knows for a day or week metric (R74)', async () => {
    for (const zone of [undefined, 'Mars/Olympus']) {
      expect(await preview('day', zone)).toMatchObject({ status: 400, json: { error: 'invalid' } });
    }
    expect(tool.hits).toEqual([]);
    expect((await preview('instant')).status).toBe(200);
  });

  it('runs at most 3 at a time per organization', async () => {
    const running = [1, 2, 3].map(() => preview('instant', 'UTC', '/held'));
    await expect.poll(() => held.length, { timeout: 10_000 }).toBe(3);
    expect(await preview('instant', 'UTC')).toMatchObject({ status: 429, json: { error: 'rate_limited' } });
    held.splice(0).forEach((answer) => answer());
    expect((await Promise.all(running)).map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await preview('instant', 'UTC')).status).toBe(200);
  });
});

describe('a day or week metric needs a zone (R74)', () => {
  const refused = { status: 400, json: { error: 'invalid', message: expect.stringContaining('time zone') } };

  it('on create, and on an edit of the grain or the connection', async () => {
    const base = async (over: object) => ({
      name: `Zoned ${++n}`, unit: 'count', grain: 'instant', rollup: 'sum', cadenceSeconds: 300,
      connectionId: await connect(), config: config('UTC', 'day'), ...over,
    });
    expect(await call('POST', '/api/admin/metrics', await base({ grain: 'day' }))).toMatchObject(refused);

    const instant = (await call('POST', '/api/admin/metrics', await base({}))).json.metric;
    const path = (id: string) => `/api/admin/metrics/${id}`;
    expect(await call('PATCH', path(instant.id), { grain: 'day' })).toMatchObject(refused);
    expect((await call('PATCH', path(instant.id), { grain: 'day', timeZone: 'Asia/Kolkata' })).json.metric).toMatchObject({
      grain: 'day',
      timeZone: 'Asia/Kolkata',
    });
    // the same grain again is no change
    expect((await call('PATCH', path(instant.id), { grain: 'day', name: 'Renamed' })).status).toBe(200);
    const other = await connect();
    expect(await call('PATCH', path(instant.id), { connectionId: other })).toMatchObject(refused);
    expect((await call('PATCH', path(instant.id), { connectionId: other, timeZone: 'UTC' })).status).toBe(200);
  });
});
