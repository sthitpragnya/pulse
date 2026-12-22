import { describe, expect, it } from 'vitest';
import { formatValue, sparkline } from '../../src/metrics/format.ts';

const TICKS = '▁▂▃▄▅▆▇█';

describe('formatValue', () => {
  it.each([
    [1284, 'count', '1,284'],
    [0, 'count', '0'],
    [-1284, 'count', '-1,284'],
    [1234567, 'count', '1,234,567'],
    [2 / 3, 'count', '0.67'],
    [-0, 'count', '0'],
    [0.0312, 'percent', '3.12%'],
    [0, 'percent', '0%'],
    [1, 'percent', '100%'],
    [-0.05, 'percent', '-5%'],
    [412.4, 'ms', '412 ms'],
    [1234.6, 'ms', '1,235 ms'],
    [0, 'ms', '0 ms'],
    [-412.4, 'ms', '-412 ms'],
    [2.5, 'seconds', '2.5 s'],
    [0, 'seconds', '0 s'],
    [-90, 'seconds', '-90 s'],
    [1, 'days', '1 day'],
    [3.5, 'days', '3.5 days'],
    [0, 'days', '0 days'],
    [-2, 'days', '-2 days'],
    [0.999, 'days', '1 day'], // says what it prints
    [1.001, 'days', '1 day'],
    [-0.999, 'days', '-1 day'],
    [1234.5, 'currency:USD', '$1,234.50'],
    [0, 'currency:USD', '$0.00'],
    [-1234.5, 'currency:USD', '-$1,234.50'],
    [1234.5, 'currency:EUR', '€1,234.50'],
    [1234567.5, 'currency:INR', '₹1,234,567.50'],
    [1235, 'currency:JPY', '¥1,235'],
    [-1234.6, 'currency:JPY', '-¥1,235'],
    [0, 'currency:JPY', '¥0'],
  ])('formats %d %s as %s', (value, unit, text) => {
    expect(formatValue(value, unit)).toBe(text);
  });
});

describe('sparkline', () => {
  it('is empty for no values', () => expect(sparkline([])).toBe(''));

  it('draws one tick for one value', () => {
    for (const v of [5, 0, -5]) {
      const s = sparkline([v]);
      expect(s).toHaveLength(1);
      expect(TICKS).toContain(s);
    }
  });

  it('draws a flat line for equal values', () => {
    const s = sparkline([4, 4, 4, 4]);
    expect(s).toBe(s[0]!.repeat(4));
    expect(TICKS).toContain(s[0]!);
  });

  it('scales from the smallest value to the largest', () => {
    expect(sparkline([1, 2, 3, 4, 5, 6, 7, 8])).toBe(TICKS);
    expect(sparkline([100, 800])).toBe('▁█');
    const s = sparkline([-30, 0, 30]);
    expect(s[0]).toBe('▁');
    expect(s[2]).toBe('█');
  });
});
