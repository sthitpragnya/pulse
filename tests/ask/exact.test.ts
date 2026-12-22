import { describe, expect, it } from 'vitest';
import { parseExact } from '../../src/ask/exact.ts';

describe('parseExact', () => {
  it('reads a metric and a period', () => {
    expect(parseExact('signups last-week')).toEqual({ metricText: 'signups', period: 'last-week' });
    expect(parseExact('  signups   last-week ')).toEqual({ metricText: 'signups', period: 'last-week' });
  });

  it('reads a name of several words and a comparison', () => {
    expect(parseExact('p95 latency last-24h vs previous')).toEqual({
      metricText: 'p95 latency',
      period: 'last-24h',
      comparison: 'previous',
    });
  });

  it('reads the command words in any case', () => {
    expect(parseExact('Signups Last-Week VS Previous')).toEqual({
      metricText: 'Signups',
      period: 'last-week',
      comparison: 'previous',
    });
  });

  it.each([
    'last-24h', 'today', 'yesterday', 'last-7d', 'last-30d', 'this-week', 'last-week', 'month-to-date', 'last-month',
  ])('knows %s', (period) => {
    expect(parseExact(`signups ${period}`)).toEqual({ metricText: 'signups', period });
  });

  it.each([
    '', '   ', 'signups', 'last-week', 'signups last week', 'signups last-year', 'signups last-week please',
    'signups last-week vs', 'signups last-week vs next', 'how many signups did we get last week?',
    'what is MRR?', 'signups constructor', 'signups __proto__',
  ])('returns null for %j', (text) => {
    expect(parseExact(text)).toBeNull();
  });
});
