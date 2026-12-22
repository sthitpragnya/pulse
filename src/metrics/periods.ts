import type { Grain } from '../contracts/connector.ts';

export type PeriodName =
  | 'last-24h' | 'today' | 'yesterday' | 'last-7d' | 'last-30d'
  | 'this-week' | 'last-week' | 'month-to-date' | 'last-month';
/** Half-open: [from, to). */
export type Period = { from: Date; to: Date; label: string };

const HOUR = 3_600_000;
// Only for calendar arithmetic on wall-clock numbers, which have no clock changes.
const DAY = 24 * HOUR;

const formats = new Map<string, Intl.DateTimeFormat>();

/** The clock reading in the zone, written as if it were UTC. */
export function wall(t: number, zone: string): number {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formats.set(zone, format);
  }
  const p: Record<string, number> = {};
  for (const { type, value } of format.formatToParts(t)) p[type] = Number(value);
  return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second, ((t % 1000) + 1000) % 1000);
}

/** The instant showing that reading: the earlier one if it happens twice, moved past the gap if it never does. */
export function instant(w: number, zone: string): number {
  const before = w - (wall(w - DAY, zone) - (w - DAY));
  const after = w - (wall(w + DAY, zone) - (w + DAY));
  const real = [before, after].filter((t) => wall(t, zone) === w);
  return real.length ? Math.min(...real) : before;
}

export function resolvePeriod(name: PeriodName, timeZone: string, now: Date): Period {
  const label = name.replaceAll('-', ' ');
  if (name === 'last-24h') return { from: new Date(now.getTime() - 24 * HOUR), to: now, label };
  const today = Math.floor(wall(now.getTime(), timeZone) / DAY) * DAY;
  const d = new Date(today);
  const monday = today - ((d.getUTCDay() + 6) % 7) * DAY;
  const month = (offset: number) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1);
  const bounds: Record<Exclude<PeriodName, 'last-24h'>, [number, number | null]> = {
    today: [today, null],
    yesterday: [today - DAY, today],
    'last-7d': [today - 7 * DAY, today],
    'last-30d': [today - 30 * DAY, today],
    'this-week': [monday, null],
    'last-week': [monday - 7 * DAY, monday],
    'month-to-date': [month(0), null],
    'last-month': [month(-1), month(0)],
  };
  const [from, to] = bounds[name];
  return { from: new Date(instant(from, timeZone)), to: to === null ? now : new Date(instant(to, timeZone)), label };
}

const DAYS_BACK: Partial<Record<PeriodName, number>> = {
  today: 1, yesterday: 1, 'last-7d': 7, 'last-30d': 30, 'this-week': 7, 'last-week': 7,
};

/** One calendar month earlier. A day the month lacks becomes `missing`: its last day, or the end of it. */
function monthBack(w: number, missing: 'last-day' | 'month-end'): number {
  const d = new Date(w);
  const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];
  const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day <= length) return d.setUTCMonth(month - 1, day);
  return missing === 'month-end' ? Date.UTC(year, month, 1) : d.setUTCMonth(month - 1, length);
}

export function comparisonPeriod(
  p: Period,
  name: PeriodName,
  mode: 'previous' | 'same-day-last-month',
  timeZone: string,
): Period {
  const label = mode === 'previous' ? `previous ${p.label}` : `${p.label}, a month earlier`;
  const byMonth = name === 'month-to-date' || name === 'last-month';
  if (mode === 'previous' && name === 'last-24h') {
    return { from: new Date(p.from.getTime() - 24 * HOUR), to: new Date(p.to.getTime() - 24 * HOUR), label };
  }
  const from = wall(p.from.getTime(), timeZone);
  const to = wall(p.to.getTime(), timeZone);
  // An end at midnight belongs to the day before it, so this shifts the last millisecond inside the period.
  const endMonthBack = () => {
    const last = to - 1;
    const shifted = monthBack(last, 'month-end');
    return new Date(shifted).getUTCDate() === new Date(last).getUTCDate() ? shifted + 1 : shifted;
  };
  let a: number;
  let b: number;
  if (mode === 'previous' && !byMonth) {
    a = from - DAYS_BACK[name]! * DAY;
    b = to - DAYS_BACK[name]! * DAY;
  } else if (byMonth) {
    a = monthBack(from, 'month-end');
    b = monthBack(to, 'month-end');
  } else if (name === 'today' || name === 'last-24h') {
    // Up to the same time of day, on the month's last day when it is shorter: never a part of a day against a whole one.
    b = monthBack(to, 'last-day');
    a = b - (to - from);
  } else if ((DAYS_BACK[name] ?? 1) > 1) {
    // Several days: clamping both ends on their own would shrink the period, so only the end moves by a month.
    b = endMonthBack();
    a = b - (to - from);
  } else {
    a = monthBack(from, 'last-day');
    b = endMonthBack();
  }
  const start = instant(a, timeZone);
  return { from: new Date(start), to: new Date(Math.max(start, instant(b, timeZone))), label };
}

/** The zone to resolve a metric's periods in: its source's for day and week data, the person's otherwise (R22). */
export function periodTimeZone(metric: { grain: Grain; timeZone: string }, personTimeZone: string): string {
  return metric.grain === 'instant' ? personTimeZone : metric.timeZone;
}

// Names Node or a browser reports that Postgres refuses (R19).
const RENAMED: Record<string, string> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

export function canonicalTimeZone(name: string): string | null {
  if (/^[+-]/.test(name)) return null; // Intl takes offsets; they are not zones
  try {
    const zone = RENAMED[name] ?? new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
    return RENAMED[zone] ?? zone;
  } catch {
    return null;
  }
}
