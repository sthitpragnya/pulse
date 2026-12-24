import type { Grain } from '../contracts/connector.ts';
import type { Tx } from '../lib/db.ts';
import { closeQuietly, fireAlert, type Rule, resolveAlert } from './alerts.ts';

type StoredRule = Rule & {
  kind: 'threshold' | 'stale';
  op: string;
  threshold: number;
  forMinutes: number;
  staleMinutes: number;
  alertId: string | null; // the firing one
};
type Source = {
  lastSuccessAt: Date | null;
  createdAt: Date;
  pausedReason: string | null;
  nextRunAt: Date | null;
  cadence: number;
  failures: number;
};
type Metric = { grain: Grain; timeZone: string; settleMinutes: number };

/** `breach` null: nothing to judge on, so the alert stays as it is. */
type Verdict = { breach: boolean; lasted: boolean; value: number | null } | null;

/** Instant: the latest point, and whether the unbroken breaching run ending in it has lasted for_minutes. */
async function instant(tx: Tx, rule: StoredRule, source: Source | undefined): Promise<Verdict> {
  // A silence longer than 3 cadences, or 3 times the usual spacing of recent points if that is longer, ends a run:
  // nobody knows what the value did meanwhile (R73). One spacing alone is not a usual one.
  // Only the stretch that can decide is read: for_minutes back from the latest point, and one gap more.
  const [row] = await tx.query<{ value: number; breach: boolean; lasted: boolean }>(
    `WITH recent AS (SELECT ts FROM datapoints WHERE metric_id = $1 ORDER BY ts DESC LIMIT 11),
     latest AS (
       SELECT max(ts) AS ts, 3 * greatest(make_interval(secs => $5), CASE WHEN count(spacing) > 1
           THEN percentile_disc(0.25) WITHIN GROUP (ORDER BY spacing) END) AS gap
       FROM (SELECT ts, ts - lag(ts) OVER (ORDER BY ts) AS spacing FROM recent) r
     ), p AS (
       SELECT d.ts, d.value, CASE $2 WHEN '>' THEN d.value > $3 WHEN '<' THEN d.value < $3
           WHEN '>=' THEN d.value >= $3 ELSE d.value <= $3 END AS breach,
         lead(d.ts) OVER (ORDER BY d.ts) - d.ts > latest.gap AS silent_after
       FROM datapoints d, latest
       WHERE d.metric_id = $1 AND d.ts >= latest.ts - make_interval(mins => $4) - latest.gap
     )
     SELECT value, breach, ts - (
       SELECT min(ts) FROM p WHERE ts > coalesce(
         (SELECT max(ts) FROM p WHERE NOT breach OR silent_after), '-infinity')
     ) >= make_interval(mins => $4) AS lasted
     FROM p ORDER BY ts DESC LIMIT 1`,
    [rule.metricId, rule.op, rule.threshold, rule.forMinutes, source?.cadence ?? 60],
  );
  return row ?? null;
}

/**
 * Day and week: the latest period that has ended, in the metric's zone, and settled, with a value read after that
 * (created_at is the last read, R66). Never a partial count.
 */
async function period(tx: Tx, rule: StoredRule, m: Metric, now: Date): Promise<Verdict> {
  const [row] = await tx.query<{ value: number; breach: boolean }>(
    `SELECT value, CASE $2 WHEN '>' THEN value > $3 WHEN '<' THEN value < $3
       WHEN '>=' THEN value >= $3 ELSE value <= $3 END AS breach
     FROM datapoints, LATERAL (SELECT ((date_trunc($4, ts, $5) AT TIME ZONE $5)
         + CASE $4 WHEN 'week' THEN interval '7 days' ELSE interval '1 day' END) AT TIME ZONE $5
       + make_interval(mins => $6) AS settled) s
     WHERE metric_id = $1 AND settled <= $7 AND datapoints.created_at >= settled
     ORDER BY ts DESC LIMIT 1`,
    [rule.metricId, rule.op, rule.threshold, m.grain, m.timeZone, m.settleMinutes, now],
  );
  return row ? { ...row, lasted: true } : null;
}

function stale(rule: StoredRule, source: Source | undefined, now: Date): Verdict {
  if (!source) return null;
  const since = source.lastSuccessAt ?? source.createdAt;
  const breach = now.getTime() - since.getTime() >= rule.staleMinutes * 60_000;
  // A source just resumed is due but not yet fetched: give it one cadence. A failing one gets no such grace.
  const awaited = !source.failures && source.nextRunAt && now.getTime() < source.nextRunAt.getTime() + source.cadence * 1000;
  return breach && awaited ? null : { breach, lasted: true, value: null };
}

/** Only in asOrg. Fires and resolves the metric's alerts and queues their messages, all in the caller's transaction. */
export async function evaluateRules(tx: Tx, metricId: string, now: Date): Promise<void> {
  // The source row is the lock that makes evaluations of one metric serial.
  const [source] = await tx.query<Source>(
    `SELECT last_success_at AS "lastSuccessAt", created_at AS "createdAt", paused_reason AS "pausedReason",
       next_run_at AS "nextRunAt", cadence_seconds AS cadence, consecutive_failures AS failures
     FROM metric_sources WHERE metric_id = $1 FOR UPDATE`,
    [metricId],
  );
  const [metric] = await tx.query<Metric>(
    `SELECT grain, time_zone AS "timeZone", settle_minutes AS "settleMinutes"
     FROM metrics WHERE id = $1 AND archived_at IS NULL`,
    [metricId],
  );
  if (!metric || (source && source.pausedReason !== null)) return;
  const rules = await tx.query<StoredRule>(
    `SELECT r.id, r.metric_id AS "metricId", r.person_id AS "personId", r.kind, r.op, r.threshold,
       r.for_minutes AS "forMinutes", r.stale_minutes AS "staleMinutes", a.id AS "alertId"
     FROM rules r LEFT JOIN alerts a ON a.rule_id = r.id AND a.state = 'firing'
     WHERE r.metric_id = $1 ORDER BY r.id
     FOR KEY SHARE OF r`, // a rule deleted meanwhile is waited for and left out
    [metricId],
  );
  // All personal rules at once: app.effective_level for each would plan app.access anew each time.
  const allowed = rules.some((r) => r.personId)
    ? await tx.query<{ id: string }>(
        `SELECT DISTINCT r.id FROM rules r CROSS JOIN LATERAL app.access(r.person_id, $1) a WHERE r.metric_id = $1 AND a.level >= 2`,
        [metricId],
      )
    : [];
  const speaking = new Set(allowed.map((r) => r.id));
  for (const rule of rules) {
    if (rule.personId && !speaking.has(rule.id)) {
      if (rule.alertId) await closeQuietly(tx, rule.alertId, rule.personId, now);
      continue;
    }
    const verdict =
      rule.kind === 'stale'
        ? stale(rule, source, now)
        : metric.grain === 'instant'
          ? await instant(tx, rule, source)
          : await period(tx, rule, metric, now);
    if (!verdict) continue;
    if (!verdict.breach) {
      if (rule.alertId) await resolveAlert(tx, rule, rule.alertId, now);
    } else if (rule.alertId) {
      // Not after the rule was edited: the value belongs with the condition the alert keeps.
      await tx.query(
        `UPDATE alerts SET value = $2 WHERE id = $1 AND op IS NOT DISTINCT FROM $3 AND threshold IS NOT DISTINCT FROM $4`,
        [rule.alertId, verdict.value, rule.op, rule.threshold],
      );
    } else if (verdict.lasted) {
      await fireAlert(tx, rule, verdict.value, now);
    }
  }
}
