import type { PeriodName } from '../metrics/periods.ts';

export const PERIODS = [
  'last-24h', 'today', 'yesterday', 'last-7d', 'last-30d', 'this-week', 'last-week', 'month-to-date', 'last-month',
] as const satisfies readonly PeriodName[];

/** A period as people type it: "last-week", "last week" or "last 7 days". */
const spelled = (words: string[]) => words.join('-').toLowerCase().replace(/-(day|hour)s$/, (_, unit: string) => unit[0]!);

/** "<metric> <period> [vs previous]", which works with AI off. Null for anything else. */
export function parseExact(text: string): { metricText: string; period: PeriodName; comparison?: 'previous' } | null {
  // Split, not one pattern: a pattern with a lazy name backtracks badly on long runs of spaces.
  const words = text.trim().split(/\s+/);
  // Phones capitalise, so the command words are read in any case; the metric text stays as typed.
  const compared = words.at(-2)?.toLowerCase() === 'vs' && words.at(-1)?.toLowerCase() === 'previous';
  if (compared) words.length -= 2;
  // Whole words from the end, and no period ends in another one, so at most one length fits.
  for (const length of [1, 2, 3]) {
    const period = PERIODS.find((p) => p === spelled(words.slice(-length)));
    if (!period) continue;
    const metricText = words.slice(0, -length).join(' ');
    return metricText ? { metricText, period, ...(compared && { comparison: 'previous' as const }) } : null;
  }
  return null;
}
