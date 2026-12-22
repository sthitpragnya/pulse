// What a message says, read as its recipient: row security and app.access decide what there is to say.
import { z } from 'zod';
import type { Point } from '../contracts/connector.ts';
import type { OutboundMessage } from '../contracts/messages.ts';
import { metricLink } from '../contracts/paths.ts';
import type { Tx } from '../lib/db.ts';
import { formatValue, sparkline } from '../metrics/format.ts';
import { comparisonPeriod, type PeriodName, periodTimeZone, resolvePeriod } from '../metrics/periods.ts';
import { compare, getSeries, type MetricSummary } from '../metrics/query.ts';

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

export async function personZone(tx: Tx): Promise<string> {
  const [row] = await tx.query<{ zone: string }>(
    'SELECT time_zone AS zone FROM persons WHERE id = app.current_person()',
  );
  return row!.zone;
}

/** A period of the metric, its value against the one before, and the daily points of the 30 days up to its end. */
export async function figures(tx: Tx, m: Listed, name: PeriodName, zone: string, now: Date) {
  const tz = periodTimeZone(m, zone);
  const period = resolvePeriod(name, tz, now);
  const result = await compare(tx, m.id, period, comparisonPeriod(period, name, 'previous', tz));
  const month = resolvePeriod('last-30d', tz, now);
  const points: Point[] =
    (await getSeries(tx, m.id, { ...month, to: name === 'last-24h' ? month.to : period.to }, 'day')) ?? [];
  return { period, value: result?.a ?? null, deltaPct: result?.deltaPct ?? null, spark: points.map((p) => p.value) };
}

const PREVIOUS = { instant: ['yesterday', 'day'], day: ['yesterday', 'day'], week: ['last-week', 'week'] } as const;

async function digest(tx: Tx, at: Date, baseUrl: string): Promise<OutboundMessage | null> {
  const metrics = (await listMetrics(tx)).filter(isMine);
  if (!metrics.length) return null;
  const zone = await personZone(tx);
  const lines: string[] = [];
  for (const m of metrics) {
    const [name, unit] = PREVIOUS[m.grain];
    const f = await figures(tx, m, name, zone, at);
    const link = metricLink(baseUrl, m.id);
    if (f.value === null) {
      lines.push(`${m.name}: no data yet ${link}`);
      continue;
    }
    // Early: not settled yet, or (day and week) a value last read before it had, so it may be a partial count.
    const settled = new Date(f.period.to.getTime() + m.settleMinutes * 60_000);
    const early =
      settled > at ||
      (m.grain !== 'instant' &&
        (
          await tx.query('SELECT 1 FROM datapoints WHERE metric_id = $1 AND ts >= $2 AND ts < $3 AND created_at < $4', [
            m.id,
            f.period.from,
            f.period.to,
            settled,
          ])
        ).length > 0);
    const delta =
      f.deltaPct === null
        ? ''
        : ` (${f.deltaPct > 0 ? '+' : ''}${formatValue(f.deltaPct / 100, 'percent')} vs previous ${unit})`;
    lines.push(
      `${m.name}: ${formatValue(f.value, m.unit)}${delta}${early ? ', early figure' : ''} ${sparkline(f.spark)} ${link}`,
    );
  }
  return { text: 'Your daily digest', lines, buttons: [] };
}

const alertPayload = z.object({ alertId: z.uuid() });
const failingPayload = z.object({ metricId: z.uuid() });

/** Null when the alert is gone, its source paused, or the reader is no longer one its rule speaks to. */
async function alert(tx: Tx, kind: string, alertId: string, baseUrl: string): Promise<OutboundMessage | null> {
  // The level a rule's recipient needs: Own for a default rule, Alert for a personal one.
  const [row] = await tx.query<{
    metricId: string;
    name: string;
    unit: string;
    ruleKind: 'threshold' | 'stale';
    op: string;
    threshold: number;
    staleMinutes: number;
    value: number | null;
  }>(
    `SELECT m.id AS "metricId", m.name, m.unit, r.kind AS "ruleKind", r.op, r.threshold,
       r.stale_minutes AS "staleMinutes", a.value
     FROM alerts a JOIN rules r ON r.id = a.rule_id JOIN metrics m ON m.id = r.metric_id
     WHERE a.id = $1
       AND app.effective_level(app.current_person(), m.id) >= CASE WHEN r.person_id IS NULL THEN 3 ELSE 2 END
       AND NOT EXISTS (SELECT FROM metric_sources s WHERE s.metric_id = m.id AND s.paused_reason IS NOT NULL)`,
    [alertId],
  );
  if (!row) return null;
  const what =
    row.ruleKind === 'stale'
      ? `no update for ${row.staleMinutes} minutes`
      : `${row.value === null ? '' : `${formatValue(row.value, row.unit)}, `}${row.op} ${formatValue(row.threshold, row.unit)}`;
  const text = kind === 'alert_resolved' ? `Resolved: ${row.name}` : `Alert: ${row.name}`;
  const lines = [kind === 'alert_resolved' ? `${row.name} is back to normal.` : `${row.name}: ${what}`];
  return { text, lines, buttons: [{ id: 'open', label: 'Open', value: metricLink(baseUrl, row.metricId) }] };
}

/** The reason is not here: a person cannot read last_error, so delivery adds it after this check. */
async function failing(tx: Tx, metricId: string, baseUrl: string): Promise<OutboundMessage | null> {
  const [row] = await tx.query<{ name: string }>(
    `SELECT m.name FROM metrics m JOIN metric_sources s ON s.metric_id = m.id
     WHERE m.id = $1 AND s.paused_reason IS NULL AND app.effective_level(app.current_person(), m.id) = 3`,
    [metricId],
  );
  if (!row) return null;
  return {
    text: `${row.name} is not updating`,
    lines: [`${row.name} has failed to update several times in a row.`],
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
  return kind === 'source_failing' && p.success ? failing(tx, p.data.metricId, baseUrl) : null;
}
