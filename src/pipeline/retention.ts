// Daily rollups and their pruning. Raw points are deleted only after their day was rolled up.
import type { AppDeps } from '../contracts/deps.ts';
import { log } from '../lib/log.ts';
import { RAW_RETENTION_DAYS } from '../metrics/query.ts';
import { rollUp } from '../metrics/rollups.ts';

const BATCH = 10_000;
const RECENT_DAYS = 3;
const OUTBOX_DAYS = 90;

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
    // In parts: after months without a worker, one query for all days would run into the time limit, every day anew.
    for (let i = 0; i < days.length; i += 30) await rollUp(tx, metricId, days.slice(i, i + 30).map((d) => d.ts), now);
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
        // Slack repeats an event for about an hour.
        await tx.query(`DELETE FROM slack_events WHERE received_at < $1::timestamptz - interval '1 day'`, [now]);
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
