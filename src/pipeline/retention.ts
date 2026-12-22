// Daily rollups and their pruning. Raw points are deleted only after their day was rolled up.
import type { AppDeps } from '../contracts/deps.ts';
import type { Tx } from '../lib/db.ts';
import { log } from '../lib/log.ts';
import { RAW_RETENTION_DAYS } from '../metrics/query.ts';

const BATCH = 10_000;
const RECENT_DAYS = 3;
const OUTBOX_DAYS = 90;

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

async function prune(deps: AppDeps, orgId: string, metricId: string, now: Date) {
  await deps.db.asOrg(orgId, async (tx) => {
    // One time for every day that is about to lose points, and for the last few days.
    const days = await tx.query<{ ts: Date }>(
      `SELECT min(d.ts) AS ts FROM datapoints d JOIN metrics m ON m.id = d.metric_id
       WHERE d.metric_id = $1 AND (d.ts < $2::timestamptz - make_interval(days => $3)
         OR d.ts >= date_trunc('day', $2::timestamptz, m.time_zone) - make_interval(days => $4))
       GROUP BY date_trunc('day', d.ts, m.time_zone)`,
      [metricId, now, RAW_RETENTION_DAYS, RECENT_DAYS],
    );
    if (days.length) await rollUp(tx, metricId, days.map((d) => d.ts), now);
    // By metric, so that the primary key finds them.
    await tx.query(
      `DELETE FROM rollups_daily WHERE metric_id = $1 AND day < ($2::timestamptz - interval '2 years')::date`,
      [metricId, now],
    );
  });
  let deleted: number;
  do {
    const rows = await deps.db.asOrg(orgId, (tx) =>
      tx.query(
        `DELETE FROM datapoints WHERE metric_id = $1 AND ts IN (
           -- Oldest first, so that only the oldest day left can be partial.
           SELECT ts FROM datapoints WHERE metric_id = $1 AND ts < $2::timestamptz - make_interval(days => $3)
           ORDER BY ts LIMIT $4)
         RETURNING 1`,
        [metricId, now, RAW_RETENTION_DAYS, BATCH],
      ),
    );
    deleted = rows.length;
  } while (deleted === BATCH);
}

export async function runRetention(deps: AppDeps, now: Date): Promise<void> {
  const orgs = await deps.db.asPlatform((tx) => tx.query<{ id: string }>('SELECT id FROM orgs'));
  for (const { id: orgId } of orgs) {
    try {
      const metrics = await deps.db.asOrg(orgId, async (tx) => {
        // Finished messages, but for those of an alert that still fires: its "resolved" and cooldown read them (R87).
        await tx.query(
          `DELETE FROM outbox o WHERE o.status IN ('sent', 'skipped', 'failed')
             AND coalesce(o.claimed_at, o.not_before) < $1::timestamptz - make_interval(days => $2)
             AND NOT EXISTS (SELECT FROM alerts a WHERE a.state = 'firing' AND a.id::text = o.payload->>'alertId')`,
          [now, OUTBOX_DAYS],
        );
        return tx.query<{ id: string }>('SELECT id FROM metrics');
      });
      for (const { id } of metrics) {
        await prune(deps, orgId, id, now).catch((error) => log.error('retention failed', { orgId, metricId: id, error }));
      }
    } catch (error) {
      log.error('retention failed', { orgId, error });
    }
  }
}
