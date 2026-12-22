// Alert state and the outbox rows that go with it. Payloads hold ids only: access is checked again when sending.
import type { Tx } from '../lib/db.ts';

const COOLDOWN_MS = 30 * 60_000;

export type Rule = { id: string; metricId: string; personId: string | null };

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

/** Who a rule speaks to today: a personal rule its person while they have access, a default rule the owners. */
async function recipients(tx: Tx, rule: Rule): Promise<string[]> {
  if (!rule.personId) return owners(tx, rule.metricId);
  const [row] = await tx.query<{ level: number }>('SELECT app.effective_level($1, $2) AS level', [
    rule.personId,
    rule.metricId,
  ]);
  return row!.level ? [rule.personId] : [];
}

export async function fireAlert(tx: Tx, rule: Rule, value: number | null, now: Date) {
  const [alert] = await tx.query<{ id: string }>(
    `INSERT INTO alerts (org_id, rule_id, state, fired_at, value)
     VALUES (app.current_org(), $1, 'firing', $2, $3) RETURNING id`,
    [rule.id, now, value],
  );
  for (const person of await recipients(tx, rule)) {
    // Cooldown runs from the last message that really went out, per rule and person.
    const [last] = await tx.query<{ at: Date | null }>(
      `SELECT max(claimed_at) AS at FROM outbox
       WHERE person_id = $1 AND kind = 'alert_fired' AND status = 'sent' AND payload->>'ruleId' = $2`,
      [person, rule.id],
    );
    const notBefore = new Date(Math.max(now.getTime(), (last!.at?.getTime() ?? -Infinity) + COOLDOWN_MS));
    const payload = { alertId: alert!.id, ruleId: rule.id, metricId: rule.metricId };
    await queue(tx, 'alert_fired', person, payload, `alert:${alert!.id}:fired:${person}`, notBefore);
  }
}

export async function resolveAlert(tx: Tx, rule: Rule, alertId: string, now: Date) {
  await tx.query(`UPDATE alerts SET state = 'resolved', resolved_at = $2 WHERE id = $1`, [alertId, now]);
  // A message still held back is now old news.
  await tx.query(
    `UPDATE outbox SET status = 'skipped'
     WHERE kind = 'alert_fired' AND payload->>'alertId' = $1 AND status = 'pending' AND not_before > $2`,
    [alertId, now],
  );
  // "Resolved" goes only to those who were, or are about to be, told it fired.
  const told = await tx.query<{ person: string }>(
    `SELECT person_id AS person FROM outbox
     WHERE kind = 'alert_fired' AND payload->>'alertId' = $1 AND status IN ('pending', 'sending', 'sent')`,
    [alertId],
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
    await queue(tx, 'source_failing', person, { sourceId, metricId }, key, now);
  }
}
