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
    for (const typed of [period, period.replaceAll('-', ' '), period.replaceAll('-', '  ').toUpperCase()]) {
      expect(parseExact(`signups ${typed}`), typed).toEqual({ metricText: 'signups', period });
      expect(parseExact(`signups ${typed} vs previous`), typed).toEqual({ metricText: 'signups', period, comparison: 'previous' });
    }
  });

  it.each([['last 7 days', 'last-7d'], ['last 30 days', 'last-30d'], ['last 24 hours', 'last-24h'], ['last-7-days', 'last-7d']])(
    'reads %s as %s',
    (typed, period) => {
      expect(parseExact(`signups ${typed}`)).toEqual({ metricText: 'signups', period });
    },
  );

  it('takes only the last period: a name may end in such words, too', () => {
    expect(parseExact('Churn last month last week')).toEqual({ metricText: 'Churn last month', period: 'last-week' });
    expect(parseExact('Churn last month yesterday vs previous')).toEqual({
      metricText: 'Churn last month', period: 'yesterday', comparison: 'previous',
    });
    expect(parseExact('sales-month to date last 7 days')).toEqual({ metricText: 'sales-month to date', period: 'last-7d' });
  });

  it.each([
    '', '   ', 'signups', 'last-week', 'last week', 'last week vs previous', 'signups last-year', 'signups last year', 'signups last-week please',
    'signups last-week vs', 'signups last-week vs next', 'how many signups did we get last week?',
    'signups last 8 days', 'signups 7 days', 'signups week', 'signups-last week', 'signups-last-week',
    'what is MRR?', 'signups constructor', 'signups __proto__',
  ])('returns null for %j', (text) => {
    expect(parseExact(text)).toBeNull();
  });
});
