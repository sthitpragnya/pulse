import type { Grain } from '../contracts/connector.ts';
import type { Tx } from '../lib/db.ts';
import { fireAlert, type Rule, resolveAlert } from './alerts.ts';

type StoredRule = Rule & {
  kind: 'threshold' | 'stale';
  op: string;
  threshold: number;
  forMinutes: number;
  staleMinutes: number;
  alertId: string | null; // the firing one
};
type Source = { lastSuccessAt: Date | null; createdAt: Date; pausedReason: string | null };
type Metric = { grain: Grain; timeZone: string; settleMinutes: number };

/** `breach` null: nothing to judge on, so the alert stays as it is. */
type Verdict = { breach: boolean; lasted: boolean; value: number | null } | null;

/** Instant: the latest point, and how long the unbroken breaching run ending in it has lasted. */
async function instant(tx: Tx, rule: StoredRule): Promise<Verdict> {
  const [row] = await tx.query<{ value: number; breach: boolean; lasted: boolean }>(
    `WITH p AS NOT MATERIALIZED (
       SELECT ts, value, CASE $2 WHEN '>' THEN value > $3 WHEN '<' THEN value < $3
         WHEN '>=' THEN value >= $3 ELSE value <= $3 END AS breach
       FROM datapoints WHERE metric_id = $1
     ), latest AS (SELECT * FROM p ORDER BY ts DESC LIMIT 1)
     SELECT value, breach, ts - (
       SELECT min(ts) FROM p
       WHERE ts > coalesce((SELECT max(ts) FROM p WHERE NOT breach), '-infinity')
     ) >= make_interval(mins => $4) AS lasted
     FROM latest`,
    [rule.metricId, rule.op, rule.threshold, rule.forMinutes],
  );
  return row ?? null;
}

/** Day and week: the latest period that has ended, in the metric's zone, and settled. Never a partial count. */
async function period(tx: Tx, rule: StoredRule, m: Metric, now: Date): Promise<Verdict> {
  const [row] = await tx.query<{ value: number; breach: boolean }>(
    `SELECT value, CASE $2 WHEN '>' THEN value > $3 WHEN '<' THEN value < $3
       WHEN '>=' THEN value >= $3 ELSE value <= $3 END AS breach
     FROM datapoints
     WHERE metric_id = $1 AND ((date_trunc($4, ts, $5) AT TIME ZONE $5)
         + CASE $4 WHEN 'week' THEN interval '7 days' ELSE interval '1 day' END) AT TIME ZONE $5
       + make_interval(mins => $6) <= $7
     ORDER BY ts DESC LIMIT 1`,
    [rule.metricId, rule.op, rule.threshold, m.grain, m.timeZone, m.settleMinutes, now],
  );
  return row ? { ...row, lasted: true } : null;
}

function stale(rule: StoredRule, source: Source | undefined, now: Date): Verdict {
  if (!source || source.pausedReason !== null) return null;
  const since = source.lastSuccessAt ?? source.createdAt;
  return { breach: now.getTime() - since.getTime() >= rule.staleMinutes * 60_000, lasted: true, value: null };
}

/** Only in asOrg. Fires and resolves the metric's alerts and queues their messages, all in the caller's transaction. */
export async function evaluateRules(tx: Tx, metricId: string, now: Date): Promise<void> {
  // The source row is the lock that makes evaluations of one metric serial.
  const [source] = await tx.query<Source>(
    `SELECT last_success_at AS "lastSuccessAt", created_at AS "createdAt", paused_reason AS "pausedReason"
     FROM metric_sources WHERE metric_id = $1 FOR UPDATE`,
    [metricId],
  );
  const [metric] = await tx.query<Metric>(
    `SELECT grain, time_zone AS "timeZone", settle_minutes AS "settleMinutes"
     FROM metrics WHERE id = $1 AND archived_at IS NULL`,
    [metricId],
  );
  if (!metric) return;
  const rules = await tx.query<StoredRule>(
    `SELECT r.id, r.metric_id AS "metricId", r.person_id AS "personId", r.kind, r.op, r.threshold,
       r.for_minutes AS "forMinutes", r.stale_minutes AS "staleMinutes", a.id AS "alertId"
     FROM rules r LEFT JOIN alerts a ON a.rule_id = r.id AND a.state = 'firing'
     WHERE r.metric_id = $1 ORDER BY r.id`,
    [metricId],
  );
  for (const rule of rules) {
    const verdict =
      rule.kind === 'stale'
        ? stale(rule, source, now)
        : metric.grain === 'instant'
          ? await instant(tx, rule)
          : await period(tx, rule, metric, now);
    if (!verdict) continue;
    if (!verdict.breach) {
      if (rule.alertId) await resolveAlert(tx, rule, rule.alertId, now);
    } else if (rule.alertId) {
      await tx.query('UPDATE alerts SET value = $2 WHERE id = $1', [rule.alertId, verdict.value]);
    } else if (verdict.lasted) {
      await fireAlert(tx, rule, verdict.value, now);
    }
  }
}
