// The model's only way to data. Each call checks the arguments, then reads as the person (`run` is asPerson), so a
// metric they cannot see is, in every way, one that does not exist.
import { z } from 'zod';
import { pathId } from '../contracts/api.ts';
import type { ChartSpec } from '../contracts/ask.ts';
import type { Tx } from '../lib/db.ts';
import { log } from '../lib/log.ts';
import { formatValue } from '../metrics/format.ts';
import { comparisonPeriod, type PeriodName, resolvePeriod } from '../metrics/periods.ts';
import { compare, earlySql, findMetrics, getMetric, getSeries, markEarly, type MetricSummary, stats } from '../metrics/query.ts';
import { edgeLabels, thin } from './chart.ts';
import { PERIODS } from './exact.ts';
import type { Ref } from './guard.ts';
import type { ToolDef } from './llm.ts';

const MAX_FOUND = 20;
const MAX_CHARTED = 5;
const MAX_TITLE = 90;
const NOT_FOUND = { error: 'metric not found' };

const period = z.enum(PERIODS);
const inputs = {
  find_metrics: z.strictObject({ text: z.string().min(1).max(500) }),
  get_series: z.strictObject({ metricId: pathId, period, granularity: z.enum(['hour', 'day']).optional() }),
  compare: z.strictObject({ metricId: pathId, period, comparison: z.enum(['previous', 'same-day-last-month']) }),
  stats: z.strictObject({ metricId: pathId, period }),
  make_chart: z.strictObject({
    kind: z.enum(['line', 'bar', 'histogram']),
    metricIds: z.array(pathId).min(1).max(MAX_CHARTED),
    period,
  }),
};
type Name = keyof typeof inputs;

const DESCRIPTIONS: Record<Name, string> = {
  find_metrics: 'Search the metrics this person can see, by name, synonym or description.',
  get_series: 'The values of one metric over a period.',
  compare: 'One metric in a period against an earlier one, with the change.',
  stats: 'Minimum, maximum, average and distribution of one metric over a period.',
  make_chart:
    'Draw a chart for the reply: line is a trend, bar compares with the period before, histogram is the ' +
    'distribution of one metric.',
};
const DEFS: ToolDef[] = (Object.keys(inputs) as Name[]).map((name) => ({
  name,
  description: DESCRIPTIONS[name],
  parameters: z.toJSONSchema(inputs[name]),
}));

/** A sortable clock reading in the zone: "2026-12-09", with "14:00" when not a whole day. */
function stamp(ts: Date, timeZone: string, day: boolean): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    dateStyle: 'short',
    ...(!day && { timeStyle: 'short' }),
  }).format(ts);
}

type Reader = { timeZone: string; now: Date };

/**
 * A period of a metric, in the metric's zone. A named day says that zone when the reader's own is another (R22). `mark`
 * adds that the figure is an early one, where it is (R88).
 */
export async function periodOf(tx: Tx, metric: MetricSummary, name: PeriodName, { timeZone, now }: Reader) {
  const current = resolvePeriod(name, metric.timeZone, now);
  if ((name === 'today' || name === 'yesterday') && metric.timeZone !== timeZone) current.label += ` (${metric.timeZone})`;
  const [row] = await tx.query<{ early: boolean }>(
    `SELECT ${earlySql('$2::timestamptz', '$3::timestamptz')} AS early FROM metrics m WHERE m.id = $1`,
    [metric.id, current.to, now],
  );
  const early = !!row?.early;
  return { current, early, mark: (text: string) => markEarly(text, early) };
}

export function createTools(
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  // The person's zone, and how a metric is called when its name alone would not tell it from another.
  ctx: Reader & { label?: (metric: MetricSummary) => string },
) {
  const refs: Ref[] = [];
  const charts: ChartSpec[] = [];
  const names: string[] = [];
  const ids = new Set<string>(); // every metric shown to the model
  // What each reference stands for, so a draft can be held to naming what its values are about (R78).
  const nameRefs = new Map<string, string>(); // metric id → ref id
  const periodRefs = new Map<string, PeriodName>(); // ref ids naming the period asked for
  // Value ref ids. `metric` and `part` say in the server's own words whose value it is and which (R86).
  const claims = new Map<string, { period: PeriodName; needs: string[]; metric: string; part: string }>();
  const chartsOf = new Map<ChartSpec, { period: PeriodName; ids: string[] }>();
  const label = ctx.label ?? ((m: MetricSummary) => m.name);

  const ref = (display: string, kind?: Ref['kind']) => {
    const id = `v${refs.length + 1}`;
    refs.push({ id, display, ...(kind && { kind }) });
    return { ref: id, value: display };
  };
  const periodRef = (display: string, period: PeriodName) => {
    const out = ref(display, 'period');
    periodRefs.set(out.ref, period);
    return out;
  };
  /** A value, with what it is and the references that must be cited beside it. */
  const value = (v: number | null, unit: string, claim: { period: PeriodName; needs: string[]; metric: string; part: string }) => {
    if (v === null) return null;
    const out = ref(formatValue(v, unit));
    claims.set(out.ref, claim);
    return out;
  };

  /** What the model is told about a metric. A name holding a number can be written only by its reference (R64). */
  function named(metric: MetricSummary) {
    const { id, name } = metric;
    if (!names.includes(name)) names.push(name);
    ids.add(id);
    let nameRef = nameRefs.get(id);
    if (!nameRef) nameRefs.set(id, (nameRef = ref(label(metric), 'name').ref));
    return { id, name, nameRef };
  }

  /** The thinned points of a series, each with its time as a sortable reading. */
  async function series(tx: Tx, metric: MetricSummary, name: PeriodName, granularity?: 'hour' | 'day') {
    const { current, early, mark } = await periodOf(tx, metric, name, ctx);
    const short = name === 'last-24h' || name === 'today' || name === 'yesterday';
    const by = granularity ?? (metric.grain === 'instant' && short ? 'hour' : 'day');
    const points = thin((await getSeries(tx, metric.id, current, by)) ?? []);
    // Only the last day or week can be unfinished; an hour more, for a day of 25.
    const last = current.to.getTime() - ((metric.grain === 'week' ? 7 : 1) * 24 + 1) * 3_600_000;
    return {
      label: mark(current.label),
      // An hour is a moment, so it is told in the reader's zone; a day is the metric's (R102).
      hourly: by === 'hour',
      points: points.map((p) => ({
        x: stamp(p.ts, by === 'day' ? metric.timeZone : ctx.timeZone, by === 'day'),
        y: p.value,
        early: early && p.ts.getTime() >= last,
      })),
    };
  }

  const handlers: { [N in Name]: (tx: Tx, input: z.infer<(typeof inputs)[N]>) => Promise<unknown> } = {
    async find_metrics(tx, { text }) {
      const found = (await findMetrics(tx, text)).slice(0, MAX_FOUND);
      return { metrics: found.map((m) => ({ ...named(m), description: m.description, unit: m.unit })) };
    },

    async get_series(tx, input) {
      const metric = await getMetric(tx, input.metricId);
      if (!metric) return NOT_FOUND;
      const line = await series(tx, metric, input.period, input.granularity);
      const zone = line.hourly && ctx.timeZone !== metric.timeZone ? ` (${ctx.timeZone})` : '';
      const about = named(metric);
      const period = periodRef(line.label, input.period);
      return {
        metric: about,
        period,
        // A point is not the period's value: its own time goes beside it (R86).
        points: line.points.map((p) => {
          const x = p.x + zone;
          const time = ref(x);
          const needs = [about.nameRef, period.ref, time.ref];
          return { time, value: value(p.y, metric.unit, { period: input.period, needs, metric: label(metric), part: markEarly(x, p.early) }) };
        }),
      };
    },

    async compare(tx, input) {
      const metric = await getMetric(tx, input.metricId);
      if (!metric) return NOT_FOUND;
      const { current, mark } = await periodOf(tx, metric, input.period, ctx);
      const earlier = comparisonPeriod(current, input.period, input.comparison, metric.timeZone);
      const result = await compare(tx, metric.id, current, earlier);
      if (!result) return NOT_FOUND;
      const about = named(metric);
      const period = periodRef(mark(current.label), input.period);
      const comparedWith = ref(earlier.label, 'period');
      const of = (v: number | null, unit: string, part: string, when = period) =>
        value(v, unit, { period: input.period, needs: [about.nameRef, when.ref], metric: label(metric), part });
      return {
        metric: about,
        period,
        value: of(result.a, metric.unit, mark(current.label)),
        comparedWith,
        comparedValue: of(result.b, metric.unit, earlier.label, comparedWith),
        change: of(result.deltaPct === null ? null : result.deltaPct / 100, 'percent', mark(`change from ${earlier.label}`)),
      };
    },

    async stats(tx, input) {
      const metric = await getMetric(tx, input.metricId);
      if (!metric) return NOT_FOUND;
      const { current, mark } = await periodOf(tx, metric, input.period, ctx);
      const s = await stats(tx, metric.id, current);
      const about = named(metric);
      const period = periodRef(mark(current.label), input.period);
      if (!s) return { metric: about, period, noData: true };
      const of = (v: number, part: string, unit = metric.unit) =>
        value(v, unit, {
          period: input.period,
          needs: [about.nameRef, period.ref],
          metric: label(metric),
          part: mark(`${current.label} ${part}`),
        });
      return {
        metric: about,
        period,
        min: of(s.min, 'minimum'),
        max: of(s.max, 'maximum'),
        average: of(s.avg, 'average'),
        distribution: s.buckets.map((b) => {
          const range = `${formatValue(b.from, metric.unit)} to ${formatValue(b.to, metric.unit)}`;
          return {
            from: of(b.from, 'range from'),
            to: of(b.to, 'range to'),
            count: of(b.count, `count from ${range}`, 'count'),
          };
        }),
      };
    },

    async make_chart(tx, { kind, metricIds, period: name }) {
      // Every id is looked up before deciding, and nothing is drawn unless all are visible.
      const found = [];
      for (const id of metricIds) found.push(await getMetric(tx, id));
      const metrics = found.filter((m) => m !== null);
      if (metrics.length !== metricIds.length) return NOT_FOUND;
      const unit = metrics[0]!.unit;
      if (metrics.some((m) => m.unit !== unit)) return { error: 'metrics in one chart need the same unit' };
      if (kind === 'histogram' && metrics.length > 1) return { error: 'a histogram takes one metric' };

      const drawn: ChartSpec['series'] = [];
      const zones = new Set(metrics.map((m) => m.timeZone));
      let early = false;
      let hourly = false;
      let said = name.replaceAll('-', ' ');
      for (const metric of metrics) {
        const { current, early: unfinished } = await periodOf(tx, metric, name, ctx);
        early ||= unfinished;
        if (zones.size === 1) said = current.label;
        let points: { x: string; y: number }[] = [];
        if (kind === 'line') {
          const line = await series(tx, metric, name);
          hourly ||= line.hourly;
          points = line.points.map(({ x, y }) => ({ x, y }));
        } else if (kind === 'bar') {
          const earlier = comparisonPeriod(current, name, 'previous', metric.timeZone);
          const result = await compare(tx, metric.id, current, earlier);
          points = [
            { x: earlier.label, y: result?.b },
            { x: current.label, y: result?.a },
          ].filter((p): p is { x: string; y: number } => typeof p.y === 'number');
        } else {
          const s = await stats(tx, metric.id, current);
          const buckets = s?.buckets ?? [];
          const edges = edgeLabels(buckets.length ? [buckets[0]!.from, ...buckets.map((b) => b.to)] : [], unit);
          // One bucket means every value was the same.
          points = buckets.map((b, i) => ({ x: b.from === b.to ? edges[i]! : `${edges[i]} – ${edges[i + 1]}`, y: b.count }));
        }
        drawn.push({ label: label(metric), points });
      }
      // The names are cut, never the period and zone after them.
      const zone = hourly ? ctx.timeZone : zones.size === 1 ? [...zones][0]! : 'several time zones';
      const suffix = `, ${markEarly(name.replaceAll('-', ' '), early)} (${zone})`;
      const joined = metrics.map(label).join(', ');
      const room = MAX_TITLE - suffix.length;
      const title = (joined.length > room ? `${joined.slice(0, room - 1)}…` : joined) + suffix;
      const chart: ChartSpec = { kind, title, unit: kind === 'histogram' ? 'count' : unit, series: drawn };
      charts.push(chart);
      chartsOf.set(chart, { period: name, ids: metrics.map((m) => m.id) });
      return {
        drawn: kind,
        metrics: metrics.map(named),
        period: periodRef(markEarly(said, early), name),
        hasData: drawn.some((s) => s.points.length > 0),
      };
    },
  };

  async function execute(name: string, input: unknown): Promise<unknown> {
    if (!Object.hasOwn(inputs, name)) return { error: 'unknown tool' };
    const parsed = inputs[name as Name].safeParse(input);
    if (!parsed.success) return { error: 'invalid arguments' };
    try {
      return await run((tx) => (handlers[name as Name] as (tx: Tx, input: unknown) => Promise<unknown>)(tx, parsed.data));
    } catch (error) {
      // The code only: a database message can quote values.
      log.error('ask tool failed', { tool: name, code: (error as { code?: string }).code });
      return { error: 'the tool failed' };
    }
  }

  return { defs: DEFS, execute, refs, charts, names, ids, nameRefs, periodRefs, claims, chartsOf };
}
