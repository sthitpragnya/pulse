// Alert state and the outbox rows that go with it. Payloads hold ids only: access is checked again when sending.
import type { Tx } from '../lib/db.ts';

const COOLDOWN_MS = 30 * 60_000;

export type Rule = { id: string; metricId: string; personId: string | null };
/** What a rule asks for, kept on each alert it fires (R90). */
export type Condition = { op: string | null; threshold: number | null; staleMinutes: number | null };

async function queue(tx: Tx, kind: string, personId: string, payload: object, key: string, notBefore: Date) {
  await tx.query(
    `INSERT INTO outbox (org_id, kind, person_id, payload, dedupe_key, not_before)
     VALUES (app.current_org(), $1, $2, $3, $4, $5) ON CONFLICT (org_id, dedupe_key) DO NOTHING`,
    [kind, personId, JSON.stringify(payload), key, notBefore],
  );
}

async function owners(tx: Tx, metricId: string): Promise<string[]> {
  const rows = await tx.query<{ id: string }>('SELECT o AS id FROM app.metric_owners($1) o', [metricId]);
  return rows.map((r) => r.id);
}

const firedKey = (alertId: string, personId: string) => `alert:${alertId}:fired:${personId}`;

/** Who a rule speaks to today: a personal rule its person while they have level 2, a default rule the owners. */
async function recipients(tx: Tx, rule: Rule): Promise<string[]> {
  if (!rule.personId) return owners(tx, rule.metricId);
  const [row] = await tx.query<{ level: number }>('SELECT app.effective_level($1, $2) AS level', [
    rule.personId,
    rule.metricId,
  ]);
  return row!.level >= 2 ? [rule.personId] : [];
}

export async function fireAlert(tx: Tx, rule: Rule & Condition, value: number | null, now: Date) {
  const [alert] = await tx.query<{ id: string }>(
    `INSERT INTO alerts (org_id, rule_id, state, fired_at, value, op, threshold, stale_minutes)
     VALUES (app.current_org(), $1, 'firing', $2, $3, $4, $5, $6) RETURNING id`,
    [rule.id, now, value, rule.op, rule.threshold, rule.staleMinutes],
  );
  for (const person of await recipients(tx, rule)) {
    // Cooldown runs from the last message sent or on its way, per rule and person. Found by dedupe_key: it is indexed.
    const [last] = await tx.query<{ at: Date | null }>(
      `SELECT max(coalesce(claimed_at, not_before)) AS at FROM outbox
       WHERE dedupe_key = ANY(ARRAY(SELECT 'alert:' || id || ':fired:' || $1::text FROM alerts WHERE rule_id = $2))
         AND status IN ('pending', 'sending', 'sent')`,
      [person, rule.id],
    );
    const notBefore = new Date(Math.max(now.getTime(), (last!.at?.getTime() ?? -Infinity) + COOLDOWN_MS));
    const payload = { alertId: alert!.id, ruleId: rule.id, metricId: rule.metricId };
    await queue(tx, 'alert_fired', person, payload, firedKey(alert!.id, person), notBefore);
  }
}

async function close(tx: Tx, alertId: string, now: Date) {
  await tx.query(`UPDATE alerts SET state = 'resolved', resolved_at = $2 WHERE id = $1`, [alertId, now]);
}

/** For a personal rule whose person no longer qualifies: no "resolved", and nothing still waiting goes out. */
export async function closeQuietly(tx: Tx, alertId: string, personId: string, now: Date) {
  await close(tx, alertId, now);
  await tx.query(`UPDATE outbox SET status = 'skipped' WHERE dedupe_key = $1 AND status = 'pending'`, [
    firedKey(alertId, personId),
  ]);
}

export async function resolveAlert(tx: Tx, rule: Rule, alertId: string, now: Date) {
  await close(tx, alertId, now);
  // Every person's possible key: equality on dedupe_key uses its index, and whoever was told is among them.
  const keys = await tx.query<{ key: string }>(`SELECT 'alert:' || $1::text || ':fired:' || id AS key FROM persons`, [
    alertId,
  ]);
  const fired = keys.map((k) => k.key);
  // A message still held back is now old news.
  await tx.query(
    `UPDATE outbox SET status = 'skipped'
     WHERE dedupe_key = ANY($1::text[]) AND status = 'pending' AND not_before > $2`,
    [fired, now],
  );
  // "Resolved" goes only to those who were, or are about to be, told it fired.
  const told = await tx.query<{ person: string }>(
    `SELECT person_id AS person FROM outbox
     WHERE dedupe_key = ANY($1::text[]) AND status IN ('pending', 'sending', 'sent')`,
    [fired],
  );
  const allowed = new Set(await recipients(tx, rule));
  for (const { person } of told) {
    if (!allowed.has(person)) continue;
    const payload = { alertId, ruleId: rule.id, metricId: rule.metricId };
    await queue(tx, 'alert_resolved', person, payload, `alert:${alertId}:resolved:${person}`, now);
  }
}

export async function notifyFailing(tx: Tx, sourceId: string, metricId: string, lastSuccessAt: Date | null, now: Date) {
  const since = lastSuccessAt?.toISOString() ?? 'never';
  for (const person of await owners(tx, metricId)) {
    const key = `failing:${sourceId}:${since}:${person}`;
    await queue(tx, 'source_failing', person, { sourceId, metricId, at: now }, key, now);
  }
}
