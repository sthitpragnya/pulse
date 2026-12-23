import type { PeriodName } from '../metrics/periods.ts';

export const PERIODS = [
  'last-24h', 'today', 'yesterday', 'last-7d', 'last-30d', 'this-week', 'last-week', 'month-to-date', 'last-month',
] as const satisfies readonly PeriodName[];

/** "<metric> <period> [vs previous]", which works with AI off. Null for anything else. */
export function parseExact(text: string): { metricText: string; period: PeriodName; comparison?: 'previous' } | null {
  // Split, not one pattern: a pattern with a lazy name backtracks badly on long runs of spaces.
  const words = text.trim().split(/\s+/);
  // Phones capitalise, so the command words are read in any case; the metric text stays as typed.
  const compared = words.at(-2)?.toLowerCase() === 'vs' && words.at(-1)?.toLowerCase() === 'previous';
  if (compared) words.length -= 2;
  const last = words.pop()?.toLowerCase();
  const period = PERIODS.find((p) => p === last);
  if (!period || !words.length) return null;
  return { metricText: words.join(' '), period, ...(compared && { comparison: 'previous' as const }) };
}
