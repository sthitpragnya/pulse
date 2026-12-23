// Every function takes a Tx from asPerson: row security hides what the person has no grant for, so a hidden
// metric, another organization's, an unknown id and a malformed one all look the same here. Row security does not
// check grants in asOrg, so there the metric lookup finds nothing.
import type { z } from 'zod';
import { type metricSummary, pathId } from '../contracts/api.ts';
import type { Point } from '../contracts/connector.ts';
import type { Tx } from '../lib/db.ts';
import type { Period } from './periods.ts';

export type MetricSummary = z.infer<typeof metricSummary> & { description: string; synonyms: string[] };

/**
 * Days raw datapoints are kept. The retention job deletes only `ts < now() - make_interval(days => this)`, rolls a
 * day up before deleting any of it, and never recomputes the rollup of a day it has started to delete.
 */
export const RAW_RETENTION_DAYS = 90;

const HISTOGRAM_BUCKETS = 10;

const SUMMARY = `SELECT id, slug, name, description, synonyms, unit, grain, rollup, time_zone AS "timeZone" FROM metrics
  WHERE app.current_person() IS NOT NULL`;

export async function findMetrics(tx: Tx, text: string): Promise<MetricSummary[]> {
  if (text.includes('\0')) return []; // Postgres refuses it, and nothing stored holds it
  // strpos, not LIKE: %, _ and \ are ordinary text.
  return tx.query<MetricSummary>(
    `${SUMMARY} AND archived_at IS NULL AND EXISTS (
       SELECT FROM unnest(ARRAY[name, slug, description] || synonyms) AS t(s) WHERE strpos(lower(t.s), lower($1)) > 0)
     ORDER BY name, id`,
    [text],
  );
}

export async function getMetric(tx: Tx, metricId: string): Promise<MetricSummary | null> {
  // Checked first: a bad id would be an error that aborts the whole transaction.
  if (!pathId.safeParse(metricId).success) return null;
  const [metric] = await tx.query<MetricSummary>(`${SUMMARY} AND id = $1`, [metricId]);
  return metric ?? null;
}

// A day that began before the raw limit may be partly pruned, so its rollup stands for all of it; every other day is
// read from the raw points. Never both. Each argument is SQL: a parameter, or a column of the query around it.
// shortcut: a rolled-up day counts whole if it starts inside the period, even if the period ends during it.
const partsOf = (metric: string, from: string, to: string, zone: string, retention: string) => `
  WITH old AS (
    SELECT day::timestamp AT TIME ZONE ${zone} AS ts, sum, count, last, max FROM rollups_daily
    WHERE metric_id = ${metric}
      AND day::timestamp AT TIME ZONE ${zone} >= ${from} AND day::timestamp AT TIME ZONE ${zone} < ${to}
      AND day::timestamp AT TIME ZONE ${zone} < now() - make_interval(days => ${retention})
  ), parts AS (
    SELECT ts, sum, count, last, max FROM old
    UNION ALL
    SELECT ts, value, 1, value, value FROM datapoints
    WHERE metric_id = ${metric} AND ts >= ${from} AND ts < ${to}
      AND date_trunc('day', ts, ${zone}) NOT IN (SELECT ts FROM old)
  )`;
// $1 metric, $2 from, $3 to, $4 its zone, $5 retention days.
const PARTS = partsOf('$1', '$2', '$3', '$4', '$5');

// Added up in time order: decimals added in another order can differ in the last place, and so would two queries.
const combinedBy = (rollup: string) => `CASE ${rollup}
  WHEN 'sum' THEN sum(sum ORDER BY ts)
  WHEN 'avg' THEN sum(sum ORDER BY ts) / sum(count)
  WHEN 'max' THEN max(max)
  WHEN 'last' THEN (array_agg(last ORDER BY ts DESC))[1]
END`;
// $6 the metric's rollup.
const COMBINED = combinedBy('$6');

/**
 * SQL: these points of the metric $1, each with whether it is still early (R104): the day or week it stands for has not
 * settled, or was last read before it had. An instant metric's stands for `span`.
 */
const withEarly = (points: string, span: string, now: string) => `
  SELECT p.ts, p.value, ${earlySql('e.until', now)} AS early
  FROM (${points}) p JOIN metrics m ON m.id = $1 CROSS JOIN LATERAL (
    SELECT CASE WHEN m.grain = 'instant' AND ${span} < interval '1 day' THEN p.ts + ${span}
      ELSE ((p.ts AT TIME ZONE m.time_zone)::date + CASE m.grain WHEN 'week' THEN 7 ELSE 1 END)::timestamp AT TIME ZONE m.time_zone
    END AS until) e
  ORDER BY p.ts`;

export async function getSeries(
  tx: Tx,
  metricId: string,
  p: Period,
  granularity: 'raw' | 'hour' | 'day',
  now = new Date(),
): Promise<(Point & { early: boolean })[] | null> {
  const metric = await getMetric(tx, metricId);
  if (!metric) return null;
  const range = [metricId, p.from, p.to];
  if (granularity === 'raw') {
    const points = 'SELECT ts, value FROM datapoints WHERE metric_id = $1 AND ts >= $2 AND ts < $3';
    return tx.query(withEarly(points, "interval '0'", '$4::timestamptz'), [...range, now]);
  }
  if (granularity === 'day') {
    return tx.query(
      withEarly(`${PARTS} SELECT date_trunc('day', ts, $4) AS ts, ${COMBINED} AS value FROM parts GROUP BY 1`, "interval '1 day'", '$7::timestamptz'),
      [...range, metric.timeZone, RAW_RETENTION_DAYS, metric.rollup, now],
    );
  }
  // Hours come from raw points only. Subtracting the minutes keeps both runs of a repeated hour apart.
  const hours = `
    WITH parts AS (
      SELECT ts, value AS sum, 1 AS count, value AS last, value AS max,
        ts - ((ts AT TIME ZONE $4) - date_trunc('hour', ts AT TIME ZONE $4)) AS hour
      FROM datapoints WHERE metric_id = $1 AND ts >= $2 AND ts < $3
    )
    SELECT hour AS ts, ${combinedBy('$5')} AS value FROM parts GROUP BY hour`;
  return tx.query(withEarly(hours, "interval '1 hour'", '$6::timestamptz'), [...range, metric.timeZone, metric.rollup, now]);
}

export async function summarize(
  tx: Tx,
  metricId: string,
  p: Period,
): Promise<{ value: number | null; count: number } | null> {
  const metric = await getMetric(tx, metricId);
  if (!metric) return null;
  const [row] = await tx.query<{ value: number | null; count: number }>(
    `${PARTS} SELECT ${COMBINED} AS value, coalesce(sum(count), 0)::int AS count FROM parts`,
    [metricId, p.from, p.to, metric.timeZone, RAW_RETENTION_DAYS, metric.rollup],
  );
  return row!;
}

/**
 * `summarize` for many metrics and periods in one query, answers in the order asked: null where it would give null.
 */
export async function summarizeMany(
  tx: Tx,
  asks: { metricId: string; period: Period }[],
): Promise<({ value: number | null; count: number } | null)[]> {
  const rows = await tx.query<{ found: boolean; value: number | null; count: number }>(
    `SELECT m.id IS NOT NULL AS found, s.value, s.count
     FROM unnest($1::uuid[], $2::timestamptz[], $3::timestamptz[]) WITH ORDINALITY AS q(id, since, until, n)
     LEFT JOIN metrics m ON m.id = q.id AND app.current_person() IS NOT NULL
     LEFT JOIN LATERAL (${partsOf('m.id', 'q.since', 'q.until', 'm.time_zone', '$4')}
       SELECT ${combinedBy('m.rollup')} AS value, coalesce(sum(count), 0)::int AS count FROM parts
     ) s ON m.id IS NOT NULL
     ORDER BY q.n`,
    [
      asks.map((a) => (pathId.safeParse(a.metricId).success ? a.metricId : null)),
      asks.map((a) => a.period.from),
      asks.map((a) => a.period.to),
      RAW_RETENTION_DAYS,
    ],
  );
  return rows.map(({ found, value, count }) => (found ? { value, count } : null));
}

/**
 * SQL: is the value of metric `m` up to `until` unfinished? Its last day or week before then is not settled, or was last
 * read before it was (R88).
 */
export const earlySql = (until: string, now: string) => `(
  ((m.grain <> 'instant' OR ${until} < ${now}) AND ${until} + make_interval(mins => m.settle_minutes) > ${now})
  OR (m.grain <> 'instant' AND EXISTS (
    SELECT FROM datapoints d WHERE d.metric_id = m.id AND d.ts < ${until}
      AND d.ts >= ((${until} AT TIME ZONE m.time_zone)
        - CASE m.grain WHEN 'week' THEN interval '7 days' ELSE interval '1 day' END) AT TIME ZONE m.time_zone
      AND d.created_at < ${until} + make_interval(mins => m.settle_minutes))))`;

export const markEarly = (text: string, early: boolean) => (early ? `${text}, early figure` : text);

/** The change from b to a in percent; null without both, or from zero. */
export const percentChange = (a: number | null, b: number | null) =>
  a === null || !b ? null : ((a - b) / Math.abs(b)) * 100;

/** deltaPct is a percent, (a - b) / |b| * 100, while formatValue(x, 'percent') takes a fraction. */
export async function compare(
  tx: Tx,
  metricId: string,
  a: Period,
  b: Period,
): Promise<{ a: number | null; b: number | null; deltaPct: number | null } | null> {
  // One after the other: a transaction has one connection.
  const first = await summarize(tx, metricId, a);
  const second = await summarize(tx, metricId, b);
  if (!first || !second) return null;
  const [x, y] = [first.value, second.value];
  return { a: x, b: y, deltaPct: percentChange(x, y) };
}

/** Over the raw points, so it reaches back RAW_RETENTION_DAYS. Null when the period has none. */
export async function stats(
  tx: Tx,
  metricId: string,
  p: Period,
): Promise<{ min: number; max: number; avg: number; buckets: { from: number; to: number; count: number }[] } | null> {
  if (!(await getMetric(tx, metricId))) return null;
  const rows = await tx.query<{ min: number; max: number; avg: number; bucket: number; count: number }>(
    `WITH points AS (SELECT value FROM datapoints WHERE metric_id = $1 AND ts >= $2 AND ts < $3),
       s AS (SELECT min(value) AS min, max(value) AS max, avg(value) AS avg FROM points)
     SELECT s.min, s.max, s.avg,
       CASE WHEN s.max > s.min THEN least(width_bucket(value, s.min, s.max, $4), $4) ELSE 1 END AS bucket,
       count(*)::int AS count
     FROM points, s GROUP BY 1, 2, 3, 4`,
    [metricId, p.from, p.to, HISTOGRAM_BUCKETS],
  );
  if (!rows[0]) return null;
  const { min, max, avg } = rows[0];
  const n = max > min ? HISTOGRAM_BUCKETS : 1;
  const edge = (i: number) => (i === n ? max : min + ((max - min) * i) / n);
  const buckets = Array.from({ length: n }, (_, i) => ({
    from: edge(i),
    to: edge(i + 1),
    count: rows.find((r) => r.bucket === i + 1)?.count ?? 0,
  }));
  return { min, max, avg, buckets };
}
