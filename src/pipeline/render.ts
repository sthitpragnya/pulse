// What a message says, read as its recipient: row security and app.access decide what there is to say.
import { z } from 'zod';
import type { OutboundMessage } from '../contracts/messages.ts';
import { metricLink } from '../contracts/paths.ts';
import type { Tx } from '../lib/db.ts';
import { formatValue, sparkline } from '../metrics/format.ts';
import { comparisonPeriod, type PeriodName, resolvePeriod } from '../metrics/periods.ts';
import { type MetricSummary, percentChange, summarizeMany } from '../metrics/query.ts';

export type Listed = MetricSummary & {
  level: 1 | 2 | 3;
  followed: boolean;
  labels: { id: string; name: string }[];
  settleMinutes: number;
  sourceUrl: string | null;
};

/** Every metric the person of this transaction may see. */
export function listMetrics(tx: Tx): Promise<Listed[]> {
  return tx.query<Listed>(
    `SELECT m.id, m.slug, m.name, m.description, m.synonyms, m.unit, m.grain, m.rollup, m.time_zone AS "timeZone",
       m.settle_minutes AS "settleMinutes", m.source_url AS "sourceUrl", a.level,
       EXISTS (SELECT FROM subscriptions s WHERE s.metric_id = m.id AND s.person_id = app.current_person()) AS followed,
       (SELECT coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name) ORDER BY l.name), '[]')
        FROM metric_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.metric_id = m.id) AS labels
     FROM metrics m
     JOIN (SELECT metric_id, max(level)::int AS level FROM app.access(app.current_person()) GROUP BY metric_id) a
       ON a.metric_id = m.id
     ORDER BY m.name, m.id`,
  );
}

/** Home and the digest show what a person owns or follows. */
export const isMine = (m: Listed) => m.followed || m.level === 3;

export type Status = {
  id: string;
  lastSuccessAt: Date | null;
  pausedReason: string | null;
  /** The last day or week before `until` is not settled, or was last read before it was (R88). */
  early: boolean;
  /** The daily totals of the 30 days before `until`, days in the metric's zone. */
  spark: number[];
};

/** Everything about many metrics that one query can answer, each up to its own time. */
export function statuses(tx: Tx, asked: { id: string; until: Date }[], now: Date): Promise<Status[]> {
  return tx.query<Status>(
    `SELECT m.id, s.last_success_at AS "lastSuccessAt", s.paused_reason AS "pausedReason",
       ((m.grain <> 'instant' OR q.until < $3) AND q.until + make_interval(mins => m.settle_minutes) > $3)
       OR (m.grain <> 'instant' AND EXISTS (
         SELECT FROM datapoints d WHERE d.metric_id = m.id AND d.ts < q.until
           AND d.ts >= ((q.until AT TIME ZONE m.time_zone)
             - CASE m.grain WHEN 'week' THEN interval '7 days' ELSE interval '1 day' END) AT TIME ZONE m.time_zone
           AND d.created_at < q.until + make_interval(mins => m.settle_minutes))) AS early,
       ARRAY(
         SELECT CASE m.rollup WHEN 'sum' THEN r.sum WHEN 'avg' THEN r.avg WHEN 'max' THEN r.max ELSE r.last END
         FROM rollups_daily r
         WHERE r.metric_id = m.id AND r.day >= (q.until AT TIME ZONE m.time_zone)::date - 30
           AND r.day < (q.until AT TIME ZONE m.time_zone)::date
         ORDER BY r.day) AS spark
     FROM unnest($1::uuid[], $2::timestamptz[]) AS q(id, until)
     JOIN metrics m ON m.id = q.id
     LEFT JOIN metric_sources s ON s.metric_id = m.id`,
    [asked.map((a) => a.id), asked.map((a) => a.until), now],
  );
}

/** For each metric: a period in its own zone (R88), the value against the one before, and its status. */
export async function figures(tx: Tx, metrics: Listed[], name: (m: Listed) => PeriodName, now: Date) {
  const periods = metrics.map((m) => resolvePeriod(name(m), m.timeZone, now));
  const status = new Map(
    (await statuses(tx, metrics.map((m, i) => ({ id: m.id, until: periods[i]!.to })), now)).map((s) => [s.id, s]),
  );
  // The values now, then the ones before, in one go.
  const sums = await summarizeMany(tx, [
    ...metrics.map((m, i) => ({ metricId: m.id, period: periods[i]! })),
    ...metrics.map((m, i) => ({
      metricId: m.id,
      period: comparisonPeriod(periods[i]!, name(m), 'previous', m.timeZone),
    })),
  ]);
  return metrics.map((m, i) => {
    const value = sums[i]?.value ?? null;
    const deltaPct = percentChange(value, sums[metrics.length + i]?.value ?? null);
    return { m, period: periods[i]!, value, deltaPct, ...status.get(m.id)! };
  });
}

const PREVIOUS = { instant: ['yesterday', 'day'], day: ['yesterday', 'day'], week: ['last-week', 'week'] } as const;

async function digest(tx: Tx, at: Date, baseUrl: string): Promise<OutboundMessage | null> {
  const metrics = (await listMetrics(tx)).filter(isMine);
  if (!metrics.length) return null;
  const lines = (await figures(tx, metrics, (m) => PREVIOUS[m.grain][0], at)).map((f) => {
    const { m } = f;
    const link = metricLink(baseUrl, m.id);
    if (f.value === null) return `${m.name}: no data yet ${link}`;
    const delta =
      f.deltaPct === null
        ? ''
        : ` (${f.deltaPct > 0 ? '+' : ''}${formatValue(f.deltaPct / 100, 'percent')} vs previous ${PREVIOUS[m.grain][1]})`;
    return `${m.name}: ${formatValue(f.value, m.unit)}${delta}${f.early ? ', early figure' : ''} ${sparkline(f.spark)} ${link}`;
  });
  return { text: 'Your daily digest', lines, buttons: [] };
}

const OPERATORS = { '>': 'above', '<': 'below', '>=': 'at or above', '<=': 'at or below' };
const alertPayload = z.object({ alertId: z.uuid() });
const failingPayload = z.object({ metricId: z.uuid(), at: z.coerce.date().optional() });

function duration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 120) return `${minutes} minutes`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} hours` : `${Math.floor(minutes / 1440)} days`;
}

/** Null when the alert is gone, its source paused, or the reader is no longer one its rule speaks to. */
async function alert(tx: Tx, kind: string, alertId: string, baseUrl: string): Promise<OutboundMessage | null> {
  // The level a rule's recipient needs: Own for a default rule, Alert for a personal one.
  const [row] = await tx.query<{
    metricId: string;
    name: string;
    unit: string;
    op: keyof typeof OPERATORS | null;
    threshold: number | null;
    staleMinutes: number | null;
    value: number | null;
  }>(
    `SELECT m.id AS "metricId", m.name, m.unit, a.op, a.threshold, a.stale_minutes AS "staleMinutes", a.value
     FROM alerts a JOIN rules r ON r.id = a.rule_id JOIN metrics m ON m.id = r.metric_id
     WHERE a.id = $1
       AND app.effective_level(app.current_person(), m.id) >= CASE WHEN r.person_id IS NULL THEN 3 ELSE 2 END
       AND NOT EXISTS (SELECT FROM metric_sources s WHERE s.metric_id = m.id AND s.paused_reason IS NOT NULL)`,
    [alertId],
  );
  if (!row) return null;
  // The condition as it was when the alert fired (R90): the rule may have been edited since.
  const condition =
    row.staleMinutes !== null
      ? `no update for ${duration(row.staleMinutes * 60_000)}`
      : `${OPERATORS[row.op!]} ${formatValue(row.threshold!, row.unit)}`;
  const resolved = kind === 'alert_resolved';
  // A resolved alert names what it was: after an edit of the rule, "no longer above 500" need not be true.
  const line = resolved
    ? `${row.name} is ${row.staleMinutes !== null ? 'updating again' : 'back to normal'}. The alert was: ${condition}.`
    : row.staleMinutes !== null
      ? `${row.name} has had ${condition}.`
      : `${row.name} is ${formatValue(row.value!, row.unit)}, ${condition}.`;
  const text = `${resolved ? 'Resolved' : 'Alert'}: ${row.name}`;
  const lines = [line];
  return { text, lines, buttons: [{ id: 'open', label: 'Open', value: metricLink(baseUrl, row.metricId) }] };
}

/** The reason is not here: a person cannot read last_error, so delivery adds it after this check. */
async function failing(tx: Tx, metricId: string, at: Date | undefined, baseUrl: string): Promise<OutboundMessage | null> {
  const [row] = await tx.query<{ name: string; since: Date | null }>(
    `SELECT m.name, s.last_success_at AS since FROM metrics m JOIN metric_sources s ON s.metric_id = m.id
     WHERE m.id = $1 AND s.paused_reason IS NULL AND app.effective_level(app.current_person(), m.id) = 3`,
    [metricId],
  );
  if (!row) return null;
  const silent = at && row.since ? ` for ${duration(at.getTime() - row.since.getTime())}` : '';
  return {
    text: `${row.name} is not updating`,
    lines: [`${row.name} has not updated${silent}.`],
    buttons: [{ id: 'open', label: 'Open', value: metricLink(baseUrl, metricId) }],
  };
}

/**
 * Null when there is nothing this person may be told. `tx` is the recipient's. `baseUrl` is the public origin
 * for links.
 */
export async function render(
  tx: Tx,
  kind: string,
  payload: object,
  baseUrl = '',
): Promise<OutboundMessage | null> {
  if (kind === 'digest') {
    const at = z.object({ at: z.coerce.date() }).safeParse(payload);
    return at.success ? digest(tx, at.data.at, baseUrl) : null;
  }
  if (kind === 'alert_fired' || kind === 'alert_resolved') {
    const p = alertPayload.safeParse(payload);
    return p.success ? alert(tx, kind, p.data.alertId, baseUrl) : null;
  }
  const p = failingPayload.safeParse(payload);
  return kind === 'source_failing' && p.success ? failing(tx, p.data.metricId, p.data.at, baseUrl) : null;
}
