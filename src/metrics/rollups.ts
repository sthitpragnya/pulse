// The daily totals of a metric, made from its raw points. Only in asOrg.
import type { Tx } from '../lib/db.ts';
import { RAW_RETENTION_DAYS } from './query.ts';

/**
 * Rolls up the days, in the metric's zone, that hold these times. A day that began before the raw limit may already
 * be partly deleted: it gets a rollup if it has none, and otherwise keeps the one it has.
 */
export async function rollUp(tx: Tx, metricId: string, times: Date[], now: Date) {
  await tx.query(
    `WITH touched AS (
       SELECT DISTINCT m.org_id, m.id, m.time_zone, date_trunc('day', t.ts, m.time_zone) AS start
       FROM metrics m, unnest($2::timestamptz[]) AS t(ts)
       WHERE m.id = $1
     )
     INSERT INTO rollups_daily (org_id, metric_id, day, avg, sum, last, min, max, count)
     SELECT t.org_id, t.id, (t.start AT TIME ZONE t.time_zone)::date, avg(d.value), sum(d.value),
       (array_agg(d.value ORDER BY d.ts DESC))[1], min(d.value), max(d.value), count(*)
     FROM touched t JOIN datapoints d ON d.metric_id = t.id AND d.ts >= t.start
       AND d.ts < ((t.start AT TIME ZONE t.time_zone) + interval '1 day') AT TIME ZONE t.time_zone
     GROUP BY t.org_id, t.id, t.time_zone, t.start
     ON CONFLICT (metric_id, day) DO UPDATE SET avg = excluded.avg, sum = excluded.sum, last = excluded.last,
       min = excluded.min, max = excluded.max, count = excluded.count
     WHERE rollups_daily.day::timestamp AT TIME ZONE (SELECT time_zone FROM metrics WHERE id = $1)
       >= $3::timestamptz - make_interval(days => $4)`,
    [metricId, times, now, RAW_RETENTION_DAYS],
  );
}

/**
 * Recomputes a metric's daily totals from its raw points (R88). Call only when the metric's zone changed and its points
 * stayed where they were: points that moved with the zone (R94) left the totals right. The two oldest local days with
 * raw values, and everything older, keep their totals, as pruning may have taken some of their points. Only in asOrg.
 */
export async function rebuildRollups(tx: Tx, metricId: string, now: Date) {
  // One time for each local day but the oldest: the first here only marks where the kept days end.
  const [edge, ...days] = await tx.query<{ ts: Date }>(
    `SELECT min(d.ts) AS ts FROM datapoints d JOIN metrics m ON m.id = d.metric_id WHERE d.metric_id = $1
     GROUP BY date_trunc('day', d.ts, m.time_zone) ORDER BY 1 OFFSET 1`,
    [metricId],
  );
  if (!edge) return;
  await tx.query(
    `DELETE FROM rollups_daily r USING metrics m WHERE m.id = $1 AND r.metric_id = m.id
       AND r.day > ($2::timestamptz AT TIME ZONE m.time_zone)::date`,
    [metricId, edge.ts],
  );
  if (days.length) await rollUp(tx, metricId, days.map((d) => d.ts), now);
}
