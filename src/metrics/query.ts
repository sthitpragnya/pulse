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

// $1 metric, $2 from, $3 to, $4 its zone, $5 retention days. A day that began before the raw limit may be partly
// pruned, so its rollup stands for all of it; every other day is read from the raw points. Never both.
// shortcut: a rolled-up day counts whole if it starts inside the period, even if the period ends during it.
const PARTS = `
  WITH old AS (
    SELECT day::timestamp AT TIME ZONE $4 AS ts, sum, count, last, max FROM rollups_daily
    WHERE metric_id = $1
      AND day::timestamp AT TIME ZONE $4 >= $2 AND day::timestamp AT TIME ZONE $4 < $3
      AND day::timestamp AT TIME ZONE $4 < now() - make_interval(days => $5)
  ), parts AS (
    SELECT ts, sum, count, last, max FROM old
    UNION ALL
    SELECT ts, value, 1, value, value FROM datapoints
    WHERE metric_id = $1 AND ts >= $2 AND ts < $3 AND date_trunc('day', ts, $4) NOT IN (SELECT ts FROM old)
  )`;

// $6 the metric's rollup.
const COMBINED = `CASE $6
  WHEN 'sum' THEN sum(sum)
  WHEN 'avg' THEN sum(sum) / sum(count)
  WHEN 'max' THEN max(max)
  WHEN 'last' THEN (array_agg(last ORDER BY ts DESC))[1]
END`;

export async function getSeries(
  tx: Tx,
  metricId: string,
  p: Period,
  granularity: 'raw' | 'hour' | 'day',
): Promise<Point[] | null> {
  const metric = await getMetric(tx, metricId);
  if (!metric) return null;
  const range = [metricId, p.from, p.to];
  if (granularity === 'raw') {
    return tx.query<Point>('SELECT ts, value FROM datapoints WHERE metric_id = $1 AND ts >= $2 AND ts < $3 ORDER BY ts', range);
  }
  if (granularity === 'day') {
    return tx.query<Point>(
      `${PARTS} SELECT date_trunc('day', ts, $4) AS ts, ${COMBINED} AS value FROM parts GROUP BY 1 ORDER BY 1`,
      [...range, metric.timeZone, RAW_RETENTION_DAYS, metric.rollup],
    );
  }
  // Hours come from raw points only. Subtracting the minutes keeps both runs of a repeated hour apart.
  return tx.query<Point>(
    `WITH parts AS (
       SELECT ts, value AS sum, 1 AS count, value AS last, value AS max,
         ts - ((ts AT TIME ZONE $4) - date_trunc('hour', ts AT TIME ZONE $4)) AS hour
       FROM datapoints WHERE metric_id = $1 AND ts >= $2 AND ts < $3
     )
     SELECT hour AS ts, ${COMBINED.replace('$6', '$5')} AS value FROM parts GROUP BY hour ORDER BY hour`,
    [...range, metric.timeZone, metric.rollup],
  );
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
  return { a: x, b: y, deltaPct: x === null || !y ? null : ((x - y) / Math.abs(y)) * 100 };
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
