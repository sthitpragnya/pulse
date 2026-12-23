// R95: an instant metric's daily totals follow its zone. N1: a moment in Ask is written in the reader's zone.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAsk } from '../../src/ask/answer.ts';
import type { AskReply } from '../../src/contracts/ask.ts';
import { env, fakeLlm, result, type Step } from '../ask/fake.ts';
import { testApp } from '../helpers/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';
import { world } from '../pipeline/world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

const HOUR = 3_600_000;
const NEW_YORK = 'America/New_York';
const KOLKATA = 'Asia/Kolkata';

describe('a new zone for a metric (R95)', () => {
  type Total = { day: string; sum: number; count: number };

  /** Hourly points over 8 days, their totals in UTC, and one total older than any point. */
  async function setup(grain: 'instant' | 'day' = 'instant') {
    const w = await world(t);
    const m = await w.metric({ grain });
    const config = { method: 'GET', url: 'https://tool.test', headers: [], valuePath: 'a', timestampPath: 'at', combine: 'sum' };
    await w.run('UPDATE metric_sources SET config = $2 WHERE metric_id = $1', [m.id, config]);
    const now = Math.floor(Date.now() / HOUR) * HOUR;
    await w.run(
      `INSERT INTO datapoints (org_id, metric_id, ts, value)
       SELECT $1, $2, $3::timestamptz - make_interval(hours => i), i + 1 FROM generate_series(1, 192) AS i`,
      [w.org, m.id, new Date(now)],
    );
    await w.run(
      `INSERT INTO rollups_daily (org_id, metric_id, day, avg, sum, last, min, max, count)
       SELECT $1::uuid, $2::uuid, (ts AT TIME ZONE 'UTC')::date, avg(value), sum(value), (array_agg(value ORDER BY ts DESC))[1],
         min(value), max(value), count(*) FROM datapoints WHERE metric_id = $2 GROUP BY 3
       UNION ALL SELECT $1::uuid, $2::uuid, (now() - interval '200 days')::date, 9, 9, 9, 9, 9, 1`,
      [w.org, m.id],
    );
    const totals = () => w.run<Total>('SELECT day, sum, count FROM rollups_daily WHERE metric_id = $1 ORDER BY day', [m.id]);
    /** What the raw points add up to, by day in the zone. */
    const raw = (zone: string) =>
      w.run<Total>(
        `SELECT (ts AT TIME ZONE $2)::date AS day, sum(value) AS sum, count(*)::int AS count FROM datapoints
         WHERE metric_id = $1 GROUP BY 1 ORDER BY 1`,
        [m.id, zone],
      );
    const { app } = testApp({ db: t.db, env, as: { accountId: randomUUID(), personId: w.admin, orgId: w.org } });
    const patch = async (body: object) => {
      const res = await app.request(`/api/admin/metrics/${m.id}`, {
        method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    return { w, m, totals, raw, patch };
  }

  it.each([NEW_YORK, KOLKATA])('rebuilds the daily totals of an instant metric in %s, but for the oldest', async (zone) => {
    const s = await setup();
    const before = await s.totals();
    expect(await s.patch({ timeZone: zone })).toMatchObject({ status: 200, body: { metric: { timeZone: zone } } });
    const raw = await s.raw(zone);
    // The two oldest days with raw values, and all before them, stay as they were.
    const kept = raw[1]!.day;
    const after = await s.totals();
    expect(after.filter((r) => r.day > kept)).toEqual(raw.slice(2));
    expect(after.filter((r) => r.day <= kept)).toEqual(before.filter((r) => r.day <= kept));
    expect(after).not.toEqual(before);
    expect(after[0]).toMatchObject({ sum: 9 });
  });

  it('leaves them alone when the zone stays', async () => {
    const s = await setup();
    // A total no rebuild would give.
    await s.w.run('UPDATE rollups_daily SET sum = 12345 WHERE metric_id = $1 AND day > (now() - interval \'3 days\')::date', [s.m.id]);
    const before = await s.totals();
    for (const body of [{ name: `Renamed ${randomUUID()}` }, { timeZone: 'UTC' }, { rollup: 'max' }]) {
      expect((await s.patch(body)).status).toBe(200);
      expect(await s.totals()).toEqual(before);
    }
  });

  it('changes neither zone nor totals when the save is refused', async () => {
    const s = await setup();
    const before = await s.totals();
    expect((await s.patch({ timeZone: KOLKATA, ownerIds: [randomUUID()] })).status).toBe(400);
    expect(await s.totals()).toEqual(before);
    expect(await s.w.run('SELECT time_zone FROM metrics WHERE id = $1', [s.m.id])).toEqual([{ time_zone: 'UTC' }]);
  });

  it('still starts a day metric’s history again (R94)', async () => {
    const s = await setup('day');
    expect((await s.patch({ timeZone: KOLKATA })).status).toBe(200);
    expect(await s.totals()).toEqual([]);
  });

  it('is done by src/metrics, which both Pipeline and Connectors may import', async () => {
    const file = new URL('../../src/metrics/rollups.ts', import.meta.url).href;
    expect(await import(/* @vite-ignore */ file)).toMatchObject({ rollUp: expect.any(Function), rebuildRollups: expect.any(Function) });
  });
});

describe('hours in Ask (N1)', () => {
  /** A person in Kolkata, and metrics in the given zones with a value for each of the last 72 hours. */
  async function setup(zones: string[], person = KOLKATA) {
    const w = await world(t);
    await w.run('UPDATE persons SET time_zone = $2 WHERE id = $1', [w.owner, person]);
    const now = Date.now();
    const ids: string[] = [];
    for (const [i, zone] of zones.entries()) {
      const m = await w.metric({ zone });
      ids.push(m.id);
      await w.run('UPDATE metrics SET name = $2 WHERE id = $1', [m.id, `Live${'x'.repeat(i)}`]);
      await t.db.asOrg(w.org, async (tx) => {
        for (let h = 0; h < 72; h++) await insert(tx, 'datapoints', { org_id: w.org, metric_id: m.id, ts: new Date(now - h * HOUR), value: h });
      });
    }
    const { deps } = testApp({ db: t.db, env });
    const ask = (tool: { name: string; input: object }, period: string, write: (r: any) => string): Promise<AskReply> => {
      const { llm } = fakeLlm({
        interpret: { kind: 'query', metricIds: ids, period },
        answer: (call, n): Step => (n === 0 ? [{ name: tool.name, input: { period, ...tool.input } }] : write(result(call)).replace(/<(v\d+)>/g, '{{$1}}')),
      });
      return createAsk(deps, llm)({ personId: w.owner, question: 'q', surface: 'web' });
    };
    return { w, ids, ask };
  }
  const clock = (ts: Date, timeZone: string) =>
    new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(ts);
  const POINT = (r: any) => {
    const p = r.points.at(-2);
    return `<${r.metric.nameRef}> was <${p.value.ref}> at <${p.time.ref}> in the <${r.period.ref}>.`;
  };
  const series = (id: string) => ({ name: 'get_series', input: { metricId: id } });
  /** The start of the hour in the metric's zone that holds this moment, as series cut time. */
  const hourOf = async (w: Awaited<ReturnType<typeof world>>, id: string, value: number) => {
    const [row] = await w.run<{ ts: Date }>('SELECT ts FROM datapoints WHERE metric_id = $1 AND value = $2', [id, value]);
    return new Date(Math.floor(row!.ts.getTime() / HOUR) * HOUR); // New York is whole hours from UTC
  };

  it.each(['last-24h', 'yesterday'])('are the reader’s, and say so, when the metric’s zone is another (%s)', async (period) => {
    const { w, ids, ask } = await setup([NEW_YORK]);
    const reply = await ask(series(ids[0]!), period, POINT);
    const value = Number(/was (\d+) at/.exec(reply.text)![1]);
    const ts = await hourOf(w, ids[0]!, value);
    expect(reply.text).toContain(clock(ts, KOLKATA));
    expect(reply.text).toContain(KOLKATA);
    expect(reply.text).not.toContain(clock(ts, NEW_YORK));
  });

  it('are plain when both zones are the same', async () => {
    const { w, ids, ask } = await setup([NEW_YORK], NEW_YORK);
    const reply = await ask(series(ids[0]!), 'last-24h', POINT);
    const value = Number(/was (\d+) at/.exec(reply.text)![1]);
    expect(reply.text).toContain(clock(await hourOf(w, ids[0]!, value), NEW_YORK));
    expect(reply.text).not.toContain('America');
  });

  it('leave days as days of the metric', async () => {
    const { ids, ask } = await setup([NEW_YORK]);
    const { text } = await ask(series(ids[0]!), 'last-7d', POINT);
    expect(text).toMatch(/at \d{4}-\d\d-\d\d in the last 7d\./);
    expect(text).not.toContain('Kolkata');
  });

  const CHART = (r: any) => `Here is <${r.metrics[0].nameRef}> for the <${r.period.ref}>.`;
  const chartOf = (reply: AskReply) => {
    expect(reply).toHaveProperty('chart');
    return (reply as Extract<AskReply, { kind: 'answer' }>).chart!;
  };

  it('are the reader’s along a chart, whose title names that zone', async () => {
    const { w, ids, ask } = await setup([NEW_YORK]);
    const chart = chartOf(await ask({ name: 'make_chart', input: { kind: 'line', metricIds: ids } }, 'last-24h', CHART));
    const { x, y } = chart.series[0]!.points.at(-2)!;
    expect(x).toContain(clock(await hourOf(w, ids[0]!, y), KOLKATA));
    expect(chart.title).toContain(KOLKATA);
  });

  it('are one zone’s for two metrics in different zones', async () => {
    const { ids, ask } = await setup([NEW_YORK, 'Europe/Berlin']);
    const chart = chartOf(await ask({ name: 'make_chart', input: { kind: 'line', metricIds: ids } }, 'last-24h', CHART));
    const [a, b] = chart.series.map((s) => s.points.at(-2)!);
    expect(a).toEqual(b); // the same hour of the same values
    expect(chart.title).toContain(KOLKATA);
  });

  it('do not change the zone a chart of days names', async () => {
    const { ids, ask } = await setup([NEW_YORK]);
    const chart = chartOf(await ask({ name: 'make_chart', input: { kind: 'line', metricIds: ids } }, 'last-7d', CHART));
    expect(chart.title).toContain(NEW_YORK);
    expect(chart.title).not.toContain(KOLKATA);
  });
});
