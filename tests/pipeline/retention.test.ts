import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Rollup } from '../../src/contracts/connector.ts';
import { getSeries, summarize } from '../../src/metrics/query.ts';
import { runRetention } from '../../src/pipeline/retention.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { fakeMessenger, sendDeps, spyDb, type Query } from './delivery.ts';
import { point, world, type World } from './world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

// The query library cuts raw data off by the database's clock, so these tests run on the real one.
const NOW = new Date();
const DAY = 86_400_000;
const midnight = Math.floor(NOW.getTime() / DAY) * DAY;
/** `hour` o'clock UTC, `days` days ago. */
const ago = (days: number, hour = 12) => new Date(midnight - days * DAY + hour * 3_600_000);
const date = (days: number) => ago(days).toISOString().slice(0, 10);
const CUTOFF = new Date(NOW.getTime() - 90 * DAY);

const run = (db = t.db) => runRetention(sendDeps(db, fakeMessenger().messenger), NOW);

async function filled(rollup: Rollup, zone = 'UTC') {
  const w = await world(t);
  const m = await w.metric({ zone });
  await w.run('UPDATE metrics SET rollup = $2 WHERE id = $1', [m.id, rollup]);
  for (const days of [120, 91, 90, 89, 2, 1]) {
    await w.store(m.id, point(ago(days, 1), days), point(ago(days, 11), 3 * days), point(ago(days, 23), 2 * days));
  }
  return { w, m };
}

const results = (w: World, metricId: string) =>
  t.db.asPerson(w.owner, async (tx) => {
    const p = { from: ago(200, 0), to: NOW, label: 'all' };
    return { days: await getSeries(tx, metricId, p, 'day'), total: await summarize(tx, metricId, p) };
  });

const old = async (w: World, metricId: string) => (await w.points(metricId)).filter((p) => p.ts < CUTOFF).length;
const rollups = (w: World, metricId: string) =>
  w.run<{ day: string; sum: number; count: number; min: number; max: number; last: number; avg: number }>(
    'SELECT day, sum, count, min, max, last, avg FROM rollups_daily WHERE metric_id = $1 ORDER BY day',
    [metricId],
  );

describe('retention', () => {
  it.each<[Rollup, string]>([
    ['sum', 'UTC'],
    ['avg', 'Asia/Kolkata'],
    ['last', 'America/New_York'],
    ['max', 'UTC'],
  ])('gives the same %s results before and after, in %s', async (rollup, zone) => {
    const { w, m } = await filled(rollup, zone);
    const before = await results(w, m.id);
    await run();
    expect(await results(w, m.id)).toEqual(before);
    expect(await old(w, m.id)).toBe(0);
    await run();
    expect(await results(w, m.id)).toEqual(before);
  });

  it('writes the rollups before the raw rows go, and keeps the recent rows', async () => {
    const { w, m } = await filled('sum');
    await run();
    const byDay = new Map((await rollups(w, m.id)).map((r) => [r.day, r]));
    expect(byDay.get(date(120))).toEqual({ day: date(120), sum: 720, count: 3, min: 120, max: 360, last: 240, avg: 240 });
    // Yesterday and the days before are rolled up too, raw rows and all.
    expect(byDay.get(date(1))).toMatchObject({ sum: 6, count: 3 });
    expect(byDay.get(date(2))).toMatchObject({ sum: 12, count: 3 });
    const left = (await w.points(m.id)).map((p) => p.ts);
    expect(left).toEqual(expect.arrayContaining([ago(89, 1), ago(1, 23)]));
    expect(left.every((ts) => ts >= CUTOFF)).toBe(true);
  });

  it('keeps the whole rollup of a day that is already half deleted', async () => {
    const { w, m } = await filled('sum');
    await run();
    const whole = await rollups(w, m.id);
    await w.store(m.id, point(ago(120, 23), 240)); // as if the last batch had not got to it
    await run();
    expect(await rollups(w, m.id)).toEqual(whole);
    expect(await old(w, m.id)).toBe(0);
  });

  it('loses nothing when it is interrupted before deleting', async () => {
    const { w, m } = await filled('sum');
    const before = await results(w, m.id);
    const log: Query[] = [];
    let armed = true;
    const deletes = /delete\s+from\s+(public\.)?datapoints/i;
    await run(spyDb(t.db, log, (sql) => armed && deletes.test(sql))).catch(() => {});
    expect(log.some((q) => deletes.test(q.sql))).toBe(true);
    armed = false;
    expect(await results(w, m.id)).toEqual(before);
    await run();
    expect(await results(w, m.id)).toEqual(before);
    expect(await old(w, m.id)).toBe(0);
  });

  it('counts a day larger than one batch once', async () => {
    const w = await world(t);
    const m = await w.metric();
    await w.run(
      `INSERT INTO datapoints (org_id, metric_id, ts, value)
       SELECT $1, $2, $3::timestamptz + make_interval(secs => n), 1 FROM generate_series(1, 25000) AS n`,
      [w.org, m.id, ago(100, 0)],
    );
    await run();
    expect(await old(w, m.id)).toBe(0);
    expect(await rollups(w, m.id)).toMatchObject([{ day: date(100), sum: 25000, count: 25000 }]);
  });

  it('drops rollups after 2 years', async () => {
    const w = await world(t);
    const m = await w.metric();
    for (const days of [800, 700]) {
      await w.run(
        `INSERT INTO rollups_daily (org_id, metric_id, day, avg, sum, last, min, max, count)
         VALUES ($1, $2, $3, 1, 1, 1, 1, 1, 1)`,
        [w.org, m.id, date(days)],
      );
    }
    await run();
    expect((await rollups(w, m.id)).map((r) => r.day)).toEqual([date(700)]);
  });
});
