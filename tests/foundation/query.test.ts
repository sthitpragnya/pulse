import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { comparisonPeriod, resolvePeriod, type PeriodName } from '../../src/metrics/periods.ts';
import { compare, findMetrics, getMetric, getSeries, stats, summarize, summarizeMany } from '../../src/metrics/query.ts';
import type { Tx } from '../../src/lib/db.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert, seedPersonas, type Personas } from '../helpers/seed.ts';

let t: TestDb;
let p: Personas;
beforeAll(async () => {
  t = await createTestDb();
  p = await seedPersonas(t.db);
});
afterAll(() => t?.drop());

const DAY = 86_400_000;
// Dates are relative to the real clock: the raw retention limit (90 days) moves with it.
const today = Math.floor(Date.now() / DAY) * DAY;
/** `offset` ms after UTC midnight, `n` days ago. */
const ago = (n: number, offset = 0) => new Date(today - n * DAY + offset);
const H = 3_600_000;
const date = (n: number) => ago(n).toISOString().slice(0, 10);
const period = (from: Date, to: Date) => ({ from, to, label: 'test' });
/** UTC days from `first` to `last` days ago, both included. */
const days = (first: number, last: number) => period(ago(first), ago(last - 1));

const as = <T>(person: string, fn: (tx: Tx) => Promise<T>) => t.db.asPerson(person, fn);
const junior = <T>(fn: (tx: Tx) => Promise<T>) => as(p.junior, fn);

type Rollup = { day: number; avg: number; sum: number; last: number; min: number; max: number; count: number };

/** A new metric in the first organization, granted to junior by name. */
async function metric(
  row: Record<string, unknown> = {},
  points: [Date, number][] = [],
  rollups: Rollup[] = [],
): Promise<string> {
  const id = randomUUID();
  const slug = `m-${randomBytes(6).toString('hex')}`;
  await t.db.asOrg(p.org, async (tx) => {
    await insert(tx, 'metrics', { id, org_id: p.org, slug, name: slug, unit: 'count', grain: 'instant', rollup: 'sum', ...row });
    await insert(tx, 'grants', { org_id: p.org, who_kind: 'person', person_id: p.junior, metric_id: id, level: 1, granted_by: p.priya });
    for (const [ts, value] of points) await insert(tx, 'datapoints', { org_id: p.org, metric_id: id, ts, value });
    for (const { day, ...r } of rollups) await insert(tx, 'rollups_daily', { org_id: p.org, metric_id: id, day: date(day), ...r });
  });
  return id;
}

const values = (points: { ts: Date; value: number }[] | null) => points!.map((x) => [x.ts.toISOString(), x.value]);
const at = (ts: Date, value: number) => [ts.toISOString(), value];

describe('summarize', () => {
  const points: [Date, number][] = [
    [ago(10, H), 10],
    [ago(10, 2 * H), 20],
    [ago(9, H), 30],
  ];

  it.each([
    ['sum', 60],
    ['avg', 20],
    ['last', 30],
    ['max', 30],
  ])('follows rollup %s', async (rollup, value) => {
    const id = await metric({ rollup }, points);
    expect(await junior((tx) => summarize(tx, id, days(10, 9)))).toEqual({ value, count: 3 });
  });

  it('includes the start of the period and excludes its end', async () => {
    const id = await metric({}, [
      [ago(11, DAY - 1000), 1],
      [ago(10), 2],
      [ago(9), 4],
    ]);
    expect(await junior((tx) => summarize(tx, id, days(10, 10)))).toEqual({ value: 2, count: 1 });
  });

  it('gives null, not 0, when the period has no data', async () => {
    const id = await metric({}, points);
    expect(await junior((tx) => summarize(tx, id, days(30, 20)))).toEqual({ value: null, count: 0 });
  });
});

describe('beyond the raw data limit', () => {
  const roll = (day: number, avg: number, sum: number, last: number, min: number, max: number, count: number) =>
    ({ day, avg, sum, last, min, max, count });

  /** Day 95: raw pruned. Day 90: raw partly pruned. Day 5: rolled up and raw. Today: not rolled up yet. */
  const history = (rollup: string) =>
    metric(
      { rollup },
      [
        [ago(90, 23 * H), 7],
        [ago(5, H), 10],
        [ago(5, 2 * H), 20],
        [ago(5, 3 * H), 30],
        [ago(0), 1],
        [ago(0, 1000), 2],
      ],
      [roll(95, 10, 30, 12, 3, 15, 3), roll(90, 10, 50, 7, 5, 20, 5), roll(5, 20, 60, 30, 10, 30, 3)],
    );

  it('uses rollups_daily for a period that starts before the limit', async () => {
    const id = await metric({}, [[ago(120, H), 1]], [roll(120, 20, 100, 30, 10, 40, 5)]);
    expect(await junior((tx) => summarize(tx, id, days(130, 100)))).toEqual({ value: 100, count: 5 });
    expect(values(await junior((tx) => getSeries(tx, id, days(130, 100), 'day')))).toEqual([at(ago(120), 100)]);
  });

  it.each([
    ['sum', 143],
    ['avg', 11],
    ['last', 2],
    ['max', 30],
  ])('loses and double counts no day when the period crosses the limit (%s)', async (rollup, value) => {
    const id = await history(rollup);
    expect(await junior((tx) => summarize(tx, id, days(100, 0)))).toEqual({ value, count: 13 });
  });

  it('gives one point for each day of a period that crosses the limit', async () => {
    const id = await history('sum');
    expect(values(await junior((tx) => getSeries(tx, id, days(100, 0), 'day')))).toEqual([
      at(ago(95), 30),
      at(ago(90), 50),
      at(ago(5), 60),
      at(ago(0), 3),
    ]);
  });

  it('takes only the days inside the period from the rollups', async () => {
    const id = await history('sum');
    expect(await junior((tx) => summarize(tx, id, days(95, 91)))).toEqual({ value: 30, count: 3 });
  });

  it('dates a rollup in the metric time zone', async () => {
    const id = await metric({ time_zone: 'Asia/Kolkata' }, [], [roll(120, 20, 100, 30, 10, 40, 5)]);
    const kolkataMidnight = (n: number) => ago(n, -5.5 * H);
    const p130 = period(kolkataMidnight(130), kolkataMidnight(100));
    expect(values(await junior((tx) => getSeries(tx, id, p130, 'day')))).toEqual([at(kolkataMidnight(120), 100)]);
  });

  it('compares a recent period with one that only the rollups still hold', async () => {
    const id = await metric({}, [[ago(5, H), 150]], [roll(120, 100, 100, 100, 100, 100, 1)]);
    expect(await junior((tx) => compare(tx, id, days(5, 5), days(120, 120)))).toEqual({ a: 150, b: 100, deltaPct: 50 });
  });
});

describe('getSeries', () => {
  it('returns raw points in time order, start included and end excluded', async () => {
    const id = await metric({}, [
      [ago(10, 2 * H), 2],
      [ago(10), 1],
      [ago(9), 3],
    ]);
    expect(values(await junior((tx) => getSeries(tx, id, days(10, 10), 'raw')))).toEqual([
      at(ago(10), 1),
      at(ago(10, 2 * H), 2),
    ]);
  });

  it.each([
    ['sum', 30, 5],
    ['avg', 15, 5],
    ['last', 20, 5],
    ['max', 20, 5],
  ])('combines the points of an hour by rollup %s', async (rollup, first, second) => {
    const id = await metric({ rollup }, [
      [ago(10, H + 60_000), 10],
      [ago(10, H + 120_000), 20],
      [ago(10, 3 * H), 5],
    ]);
    expect(values(await junior((tx) => getSeries(tx, id, days(10, 10), 'hour')))).toEqual([
      at(ago(10, H), first),
      at(ago(10, 3 * H), second),
    ]);
  });

  it('cuts days and hours in the metric time zone, whatever the person has set', async () => {
    const id = await metric({ time_zone: 'Asia/Kolkata' }, [
      [ago(10, 18 * H + 29 * 60_000), 1], // 23:59 in Kolkata
      [ago(10, 18 * H + 30 * 60_000), 2], // midnight there
    ]);
    await t.db.asOrg(p.org, (tx) =>
      tx.query("UPDATE persons SET time_zone = 'America/New_York' WHERE id = $1", [p.junior]),
    );
    const range = days(12, 8);
    expect(values(await junior((tx) => getSeries(tx, id, range, 'day')))).toEqual([
      at(ago(11, 18.5 * H), 1),
      at(ago(10, 18.5 * H), 2),
    ]);
    expect(values(await junior((tx) => getSeries(tx, id, range, 'hour')))).toEqual([
      at(ago(10, 17.5 * H), 1),
      at(ago(10, 18.5 * H), 2),
    ]);
  });

  it('returns an empty list, not null, for a visible metric without data', async () => {
    const id = await metric();
    for (const g of ['raw', 'hour', 'day'] as const) {
      expect(await junior((tx) => getSeries(tx, id, days(10, 1), g))).toEqual([]);
    }
  });
});

describe('compare', () => {
  it('gives the change from b to a in percent', async () => {
    const id = await metric({}, [
      [ago(10, H), 150],
      [ago(9, H), 100],
    ]);
    expect(await junior((tx) => compare(tx, id, days(10, 10), days(9, 9)))).toEqual({ a: 150, b: 100, deltaPct: 50 });
    expect((await junior((tx) => compare(tx, id, days(9, 9), days(10, 10))))!.deltaPct).toBeCloseTo(-100 / 3);
  });

  it('gives no percentage when b is 0', async () => {
    const id = await metric({}, [
      [ago(10, H), 5],
      [ago(9, H), 0],
    ]);
    expect(await junior((tx) => compare(tx, id, days(10, 10), days(9, 9)))).toEqual({ a: 5, b: 0, deltaPct: null });
  });

  it('gives null for a side without data', async () => {
    const id = await metric({}, [[ago(10, H), 5]]);
    const data = days(10, 10);
    const empty = days(20, 20);
    expect(await junior((tx) => compare(tx, id, data, empty))).toEqual({ a: 5, b: null, deltaPct: null });
    expect(await junior((tx) => compare(tx, id, empty, data))).toEqual({ a: null, b: 5, deltaPct: null });
  });
});

describe('stats', () => {
  it('gives min, max, average and a distribution of the points in the period', async () => {
    const id = await metric({}, [1, 2, 3, 10].map((v, i) => [ago(10, i * H), v] as [Date, number]));
    const s = (await junior((tx) => stats(tx, id, days(10, 10))))!;
    expect(s).toMatchObject({ min: 1, max: 10, avg: 4 });
    expect(s.buckets.reduce((n, b) => n + b.count, 0)).toBe(4);
    expect(s.buckets[0]!.from).toBe(1);
    expect(s.buckets.at(-1)!.to).toBe(10);
    for (const [i, b] of s.buckets.entries()) {
      expect(b.to).toBeGreaterThan(b.from);
      if (i) expect(b.from).toBeCloseTo(s.buckets[i - 1]!.to);
    }
  });

  it('copes with values that are all equal', async () => {
    const id = await metric({}, [0, 1, 2].map((i) => [ago(10, i * H), 7] as [Date, number]));
    const s = (await junior((tx) => stats(tx, id, days(10, 10))))!;
    expect(s).toMatchObject({ min: 7, max: 7, avg: 7 });
    expect(s.buckets.reduce((n, b) => n + b.count, 0)).toBe(3);
    for (const b of s.buckets) {
      expect(Number.isFinite(b.from) && Number.isFinite(b.to) && Number.isInteger(b.count)).toBe(true);
    }
  });

  it('is null for a visible metric without data', async () => {
    const id = await metric();
    expect(await junior((tx) => stats(tx, id, days(10, 1)))).toBeNull();
  });
});

describe('findMetrics', () => {
  const found = async (text: string) => (await junior((tx) => findMetrics(tx, text))).map((m) => m.id).sort();
  let churn: string;
  let percent: string;
  let thousand: string;
  let underscore: string;
  let plain: string;
  let slash: string;
  beforeAll(async () => {
    churn = await metric({
      slug: 'zeta-churn',
      name: 'Quokka Departures',
      description: 'Customers who Wandered off',
      synonyms: ['attrition', 'Logo Loss'],
    });
    percent = await metric({ name: 'uptime 100%' });
    thousand = await metric({ name: 'uptime 1000' });
    underscore = await metric({ slug: 'kiwi_rate', name: 'first kiwi' });
    plain = await metric({ slug: 'kiwixrate', name: 'second kiwi' });
    slash = await metric({ name: String.raw`path a\b` });
  });

  it.each([
    ['name', 'quokka'],
    ['slug', 'ZETA-CHURN'],
    ['synonym', 'ATTRIT'],
    ['second synonym', 'logo loss'],
    ['description', 'wandered'],
  ])('matches the %s, ignoring case', async (_field, text) => {
    expect(await found(text)).toEqual([churn]);
  });

  it('returns each match once, with what a list needs', async () => {
    const list = await junior((tx) => findMetrics(tx, 'u'));
    expect(new Set(list.map((m) => m.id)).size).toBe(list.length);
    expect((await junior((tx) => findMetrics(tx, 'quokka')))[0]).toMatchObject({
      id: churn,
      slug: 'zeta-churn',
      name: 'Quokka Departures',
      unit: 'count',
    });
  });

  it('returns what is needed to pick the period zone (R22)', async () => {
    const [m] = await junior((tx) => findMetrics(tx, 'quokka'));
    expect(m).toMatchObject({ grain: 'instant', rollup: 'sum', timeZone: 'UTC' });
  });

  it('treats %, _ and backslash as text', async () => {
    expect(await found('100%')).toEqual([percent]);
    expect(await found('%')).toEqual([percent]);
    expect(await found('kiwi_rate')).toEqual([underscore]);
    expect(await found('_')).toEqual([underscore]);
    expect(await found(String.raw`a\b`)).toEqual([slash]);
    expect(await found('uptime 1000')).toEqual([thousand]);
    expect(await found('kiwix')).toEqual([plain]);
  });

  it('treats quotes as text', async () => {
    expect(await found("' OR true --")).toEqual([]);
  });
});

describe('hidden metrics', () => {
  const range = period(new Date('2026-12-01T00:00Z'), new Date('2026-12-04T00:00Z'));
  // One after the other: a transaction has one connection.
  const everything = async (tx: Tx, id: string) => [
    await getSeries(tx, id, range, 'raw'),
    await getSeries(tx, id, range, 'hour'),
    await getSeries(tx, id, range, 'day'),
    await summarize(tx, id, range),
    await compare(tx, id, range, range),
    await stats(tx, id, range),
    await getMetric(tx, id),
  ];
  const nothing = Array(7).fill(null);

  it.each([
    ['junior', 'mrr'],
    ['priya', 'mrr'], // an admin without a grant
    ['priya', 'latency'],
    ['outsider', 'mrr'],
    ['outsider', 'latency'],
    ['outsider', 'signups'],
  ] as const)('gives %s only nulls for %s, as for an id that does not exist', async (person, name) => {
    expect(await as(p[person], (tx) => everything(tx, p[name]))).toEqual(nothing);
    expect(await as(p[person], (tx) => everything(tx, randomUUID()))).toEqual(nothing);
  });

  const search = async (person: string, text: string) =>
    (await as(person, (tx) => findMetrics(tx, text))).map((m) => m.id);

  it('keeps hidden metrics out of search', async () => {
    for (const text of ['mrr', `mrr name ${p.tag}`, `mrr description ${p.tag}`]) {
      expect(await search(p.junior, text)).toEqual([]);
      expect(await search(p.priya, text)).toEqual([]);
      expect(await search(p.outsider, text)).toEqual([]);
    }
    expect(await search(p.priya, p.tag)).toEqual([p.signups]);
    // The outsider's organization has its own "latency" and nothing of the first.
    expect(await search(p.outsider, p.tag)).toEqual([p.otherMetric]);
  });

  it('shows the same metrics to those who have a grant', async () => {
    expect(await search(p.rev, `mrr name ${p.tag}`)).toEqual([p.mrr]);
    expect((await as(p.rev, (tx) => summarize(tx, p.mrr, range)))!.count).toBeGreaterThan(0);
  });

  it('gives nulls and no results in asOrg, where row security does not check grants', async () => {
    await t.db.asOrg(p.org, async (tx) => {
      expect(await everything(tx, p.mrr)).toEqual(nothing);
      expect(await everything(tx, p.signups)).toEqual(nothing);
      expect(await findMetrics(tx, '')).toEqual([]);
      expect(await findMetrics(tx, 'mrr')).toEqual([]);
    });
  });

  it.each(['', 'nope', "1' OR '1'='1", '00000000-0000-0000-0000-00000000000g', 'a\0b'])(
    'gives nulls for the id %j and leaves the transaction usable',
    async (id) => {
      await junior(async (tx) => {
        expect(await everything(tx, id)).toEqual(nothing);
        expect(await tx.query('SELECT 1 AS one')).toEqual([{ one: 1 }]);
      });
    },
  );

  it('finds nothing for text with a NUL, without failing', async () => {
    await junior(async (tx) => {
      expect(await findMetrics(tx, 'mrr\0')).toEqual([]);
      expect(await findMetrics(tx, '\0')).toEqual([]);
      expect(await tx.query('SELECT 1 AS one')).toEqual([{ one: 1 }]);
    });
  });
});

describe('getMetric and MetricSummary (R31)', () => {
  it('give the description and synonyms along with the rest', async () => {
    const id = await metric({
      slug: 'summary-probe',
      name: 'Summary Probe',
      description: 'What it means',
      synonyms: ['probe', 'summary'],
      grain: 'day',
      time_zone: 'Asia/Kolkata',
    });
    const summary = {
      id,
      slug: 'summary-probe',
      name: 'Summary Probe',
      description: 'What it means',
      synonyms: ['probe', 'summary'],
      unit: 'count',
      grain: 'day',
      rollup: 'sum',
      timeZone: 'Asia/Kolkata',
    };
    expect(await junior((tx) => getMetric(tx, id))).toEqual(summary);
    expect(await junior((tx) => findMetrics(tx, 'summary-probe'))).toEqual([summary]);
    expect(await as(p.priya, (tx) => getMetric(tx, id))).toBeNull();
  });
});

describe('a month earlier over flat data (R26)', () => {
  let flat: string;
  beforeAll(async () => {
    const start = Date.parse('2026-01-01T06:00Z');
    flat = await metric({}, Array.from({ length: 110 }, (_, i) => [new Date(start + i * DAY), 100] as [Date, number]));
  });

  it.each<[PeriodName, string, number]>([
    ['last-7d', '2026-04-03T12:00Z', 700],
    ['last-7d', '2026-03-31T12:00Z', 700],
    ['last-30d', '2026-03-31T12:00Z', 3000],
    ['this-week', '2026-04-01T12:00Z', 300],
    ['last-week', '2026-04-06T12:00Z', 700],
  ])('%s at %s shows no change', async (name, now, total) => {
    const current = resolvePeriod(name, 'UTC', new Date(now));
    const before = comparisonPeriod(current, name, 'same-day-last-month', 'UTC');
    expect(await junior((tx) => compare(tx, flat, current, before))).toEqual({ a: total, b: total, deltaPct: 0 });
  });
});

describe('summarizeMany', () => {
  const rollup = (day: number, avg: number, sum: number, last: number, max: number, count: number) => ({
    day, avg, sum, last, min: 1, max, count,
  });
  // Raw points, and days past the raw limit that are left only as rollups.
  const points: [Date, number][] = [
    [ago(10, H), 10],
    [ago(10, 22 * H), 20],
    [ago(9, H), 30],
    [ago(8, 20 * H), 7],
  ];
  const rollups = [rollup(100, 5, 50, 4, 9, 10), rollup(99, 20, 40, 25, 30, 2)];
  const periods = [days(10, 9), days(9, 8), days(100, 99), days(100, 8), days(50, 40)];

  it('gives what summarize gives, for every rollup, grain and period, in several zones at once', async () => {
    const ids: string[] = [];
    for (const kind of ['sum', 'avg', 'last', 'max']) {
      for (const grain of ['instant', 'day', 'week']) {
        for (const time_zone of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
          ids.push(await metric({ rollup: kind, grain, time_zone }, points, rollups));
        }
      }
    }
    const asks = ids.flatMap((metricId) => periods.map((period) => ({ metricId, period })));
    await junior(async (tx) => {
      const one = [];
      for (const a of asks) one.push(await summarize(tx, a.metricId, a.period));
      expect(await summarizeMany(tx, asks)).toEqual(one);
      expect(one).toContainEqual({ value: null, count: 0 });
      expect(one.some((r) => r!.count > 4)).toBe(true); // rolled-up days were among them
    });
  });

  it('adds decimals to the same last place as summarize', async () => {
    // Newest first, so that the order rows happen to come in is not the order of time.
    const uneven = Array.from({ length: 60 }, (_, i): [Date, number] => [ago(9, (59 - i) * 60_000), 0.1 + i / 7]);
    const asks: { metricId: string; period: ReturnType<typeof days> }[] = [];
    for (const rollup of ['sum', 'avg']) {
      for (let i = 0; i < 6; i++) {
        asks.push({ metricId: await metric({ rollup }, uneven.slice(i)), period: days(10, 8) });
      }
    }
    await junior(async (tx) => {
      const one = [];
      for (const a of asks) one.push(await summarize(tx, a.metricId, a.period));
      expect(await summarizeMany(tx, asks)).toEqual(one);
    });
  });

  it('gives null wherever summarize does: hidden, archived, unknown, another organization’s, malformed', async () => {
    const seen = await metric({}, points);
    const archived = await metric({ archived_at: new Date() }, points);
    const asked = [p.mrr, seen, archived, randomUUID(), p.otherMetric, 'nonsense'];
    const period = days(10, 9);
    await junior(async (tx) => {
      const one = [];
      for (const id of asked) one.push(await summarize(tx, id, period));
      expect(one.map((r) => r === null)).toEqual([true, false, true, true, true, true]);
      expect(await summarizeMany(tx, asked.map((metricId) => ({ metricId, period })))).toEqual(one);
      expect(await summarizeMany(tx, [])).toEqual([]);
    });
    // Without a person there is nothing to see.
    expect(await t.db.asOrg(p.org, (tx) => summarizeMany(tx, [{ metricId: seen, period }]))).toEqual([null]);
  });
});
