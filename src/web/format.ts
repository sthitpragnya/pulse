import type { Reply } from './api.ts';
import { duration, formatValue } from '../metrics/format.ts';
import { canonicalTimeZone, wall } from '../metrics/periods.ts';

export const LEVEL = { 1: 'See', 2: 'Alert', 3: 'Own' } as const;

export const DAY = 86_400_000;
type When = string | number;

/** "21 Dec", a day in the metric's zone. */
export const day = (ts: When, timeZone: string) =>
  new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone });

/** "21 Dec 2026", for what may be long ago. */
export const fullDay = (ts: When, timeZone: string) =>
  new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone });

/** "Today, 09:40" or "21 Dec, 16:40", a moment in the person's zone (R22). */
export function moment(ts: string, timeZone: string) {
  const at = wall(Date.parse(ts), timeZone);
  const now = wall(Date.now(), timeZone);
  const time = new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
  if (Math.floor(at / DAY) === Math.floor(now / DAY)) return `Today, ${time}`;
  const year = new Date(at).getUTCFullYear();
  return `${day(ts, timeZone)}${year === new Date(now).getUTCFullYear() ? '' : ` ${year}`}, ${time}`;
}
/** For the middle of a sentence. */
export const since = (ts: string, timeZone: string) => moment(ts, timeZone).replace('Today, ', '');
export const updated = (ts: string | null, timeZone: string) => (ts ? `updated ${since(ts, timeZone)}` : 'never updated');

export function nextDigest({ digestTime, timeZone }: { digestTime: string; timeZone: string }) {
  const now = new Date(wall(Date.now(), timeZone)).toISOString().slice(11, 16);
  return `${now < digestTime ? 'today' : 'tomorrow'} at ${digestTime}`;
}

export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type Rule = Reply<'GET /api/metrics/:id/rules'>['rules'][number];
export type Op = Extract<Rule, { kind: 'threshold' }>['op'];
const OPERATORS: Record<Op, string> = { '<': 'below', '>': 'above', '<=': 'at or below', '>=': 'at or above' };
type Condition = { op?: Op | null; threshold?: number | null; staleMinutes?: number | null };

/** "below 1,200" or "no update for 6 hours", of a rule or of the condition an alert fired on (R90). */
export const condition = ({ op, threshold, staleMinutes }: Condition, unit: string) =>
  staleMinutes ? `no update for ${duration(staleMinutes)}` : `${OPERATORS[op!]} ${formatValue(threshold!, unit)}`;

/** What a value is typed in, for a label; empty for a count. */
export function typedIn(unit: string) {
  if (unit === 'count') return '';
  return `, in ${unit.startsWith('currency:') ? unit.slice(9) : unit}`;
}
// A percentage is stored as a fraction. 15 digits drop what binary division adds: 1.1 / 100 is 0.011000000000000001.
const exact = (n: number) => Number(n.toPrecision(15));
export const toTyped = (value: number, unit: string) => String(unit === 'percent' ? exact(value * 100) : value);
export const fromTyped = (text: string, unit: string) => (unit === 'percent' ? exact(Number(text) / 100) : Number(text));

let known: string[] | undefined;
/** Every time zone the browser knows, by its current name, and `own`, which it may not know. */
export function timeZones(own: string) {
  known ??= Intl.supportedValuesOf('timeZone').map((zone) => canonicalTimeZone(zone) ?? zone);
  return [...new Set([...known, 'UTC', own])].sort();
}
export const browserZone = () => canonicalTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? 'UTC';

export const nameOf = (person: { name: string | null; email: string }) => person.name ?? person.email;

/** The first names, and how many more there are. */
export const few = (names: string[], most = 10) =>
  names.length > most ? [...names.slice(0, most), `${names.length - most} more`] : names;
const and = new Intl.ListFormat('en-GB');
/** "Dev, Jun and Maya", for a sentence. */
export const listed = (names: string[]) => and.format(few(names));
