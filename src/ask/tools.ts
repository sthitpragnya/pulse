// The model's only way to data. Each call checks the arguments, then reads as the person (`run` is asPerson), so a
// metric they cannot see is, in every way, one that does not exist.
import { z } from 'zod';
import { pathId } from '../contracts/api.ts';
import type { ChartSpec } from '../contracts/ask.ts';
import type { Tx } from '../lib/db.ts';
import { log } from '../lib/log.ts';
import { formatValue } from '../metrics/format.ts';
import { comparisonPeriod, type PeriodName, periodTimeZone, resolvePeriod } from '../metrics/periods.ts';
import { compare, findMetrics, getMetric, getSeries, type MetricSummary, stats } from '../metrics/query.ts';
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

export function createTools(
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  ctx: { timeZone: string; now: Date }, // the person's zone
) {
  const refs: Ref[] = [];
  const charts: ChartSpec[] = [];
  const names: string[] = [];
  const ids = new Set<string>(); // every metric shown to the model
  const nameRefs = new Map<string, string>();

  const ref = (display: string) => {
    const id = `v${refs.length + 1}`;
    refs.push({ id, display });
    return { ref: id, value: display };
  };
  const value = (v: number | null, unit: string) => (v === null ? null : ref(formatValue(v, unit)));

  /** What the model is told about a metric. A name holding a number can be written only by its reference (R64). */
  function named({ id, name }: MetricSummary) {
    if (!names.includes(name)) names.push(name);
    ids.add(id);
    let nameRef = nameRefs.get(name);
    if (!nameRef) nameRefs.set(name, (nameRef = ref(name).ref));
    return { id, name, nameRef };
  }

  function resolve(metric: MetricSummary, name: PeriodName) {
    const zone = periodTimeZone(metric, ctx.timeZone);
    return { zone, current: resolvePeriod(name, zone, ctx.now) };
  }

  /** The thinned points of a series, each with its time as a sortable reading. */
  async function series(tx: Tx, metric: MetricSummary, name: PeriodName, granularity?: 'hour' | 'day') {
    const { zone, current } = resolve(metric, name);
    const short = name === 'last-24h' || name === 'today' || name === 'yesterday';
    const by = granularity ?? (metric.grain === 'instant' && short ? 'hour' : 'day');
    const points = thin((await getSeries(tx, metric.id, current, by)) ?? []);
    const at = (ts: Date) => stamp(ts, by === 'day' ? metric.timeZone : zone, by === 'day');
    return {
      label: current.label,
      zone: by === 'day' ? metric.timeZone : zone, // the one the times are read in
      points: points.map((p) => ({ x: at(new Date(p.ts)), y: p.value })),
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
      const { label, points } = await series(tx, metric, input.period, input.granularity);
      return {
        metric: named(metric),
        period: ref(label),
        points: points.map((p) => ({ time: ref(p.x), value: ref(formatValue(p.y, metric.unit)) })),
      };
    },

    async compare(tx, input) {
      const metric = await getMetric(tx, input.metricId);
      if (!metric) return NOT_FOUND;
      const { zone, current } = resolve(metric, input.period);
      const earlier = comparisonPeriod(current, input.period, input.comparison, zone);
      const result = await compare(tx, metric.id, current, earlier);
      if (!result) return NOT_FOUND;
      return {
        metric: named(metric),
        period: ref(current.label),
        value: value(result.a, metric.unit),
        comparedWith: ref(earlier.label),
        comparedValue: value(result.b, metric.unit),
        change: value(result.deltaPct === null ? null : result.deltaPct / 100, 'percent'),
      };
    },

    async stats(tx, input) {
      const metric = await getMetric(tx, input.metricId);
      if (!metric) return NOT_FOUND;
      const { current } = resolve(metric, input.period);
      const s = await stats(tx, metric.id, current);
      const head = { metric: named(metric), period: ref(current.label) };
      if (!s) return { ...head, noData: true };
      return {
        ...head,
        min: value(s.min, metric.unit),
        max: value(s.max, metric.unit),
        average: value(s.avg, metric.unit),
        distribution: s.buckets.map((b) => ({
          from: value(b.from, metric.unit),
          to: value(b.to, metric.unit),
          count: value(b.count, 'count'),
        })),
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
      const zones = new Set<string>();
      for (const metric of metrics) {
        const { zone, current } = resolve(metric, name);
        if (kind !== 'line') zones.add(zone);
        let points: { x: string; y: number }[] = [];
        if (kind === 'line') {
          const line = await series(tx, metric, name);
          points = line.points;
          zones.add(line.zone);
        } else if (kind === 'bar') {
          const earlier = comparisonPeriod(current, name, 'previous', zone);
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
        drawn.push({ label: metric.name, points });
      }
      // The names are cut, never the period and zone after them.
      const zone = zones.size === 1 ? [...zones][0]! : 'several time zones';
      const suffix = `, ${name.replaceAll('-', ' ')} (${zone})`;
      const joined = metrics.map((m) => m.name).join(', ');
      const room = MAX_TITLE - suffix.length;
      const title = (joined.length > room ? `${joined.slice(0, room - 1)}…` : joined) + suffix;
      charts.push({ kind, title, unit: kind === 'histogram' ? 'count' : unit, series: drawn });
      return { drawn: kind, metrics: metrics.map(named), hasData: drawn.some((s) => s.points.length > 0) };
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

  return { defs: DEFS, execute, refs, charts, names, ids };
}
