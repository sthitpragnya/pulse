import { describe, expect, it } from 'vitest';
import { axis } from '../../src/web/components/charts.tsx';
import { duration } from '../../src/metrics/format.ts';
import { condition, fromTyped, nextDigest, timeZones, toTyped } from '../../src/web/format.ts';

describe('numbers as they are typed', () => {
  it('stores a percentage as a fraction and shows it back unchanged', () => {
    for (const typed of ['1.1', '2.5', '7', '0.07', '33.3', '-4', '100']) expect(toTyped(fromTyped(typed, 'percent'), 'percent')).toBe(typed);
    expect(fromTyped('1.1', 'percent')).toBe(0.011);
    expect(fromTyped('1190', 'count')).toBe(1190);
  });
  it('says a time in full (R104)', () => {
    expect([1, 45, 60, 121, 150, 360, 1440, 2880, 3000, 4381].map(duration)).toEqual([
      '1 minute', '45 minutes', '60 minutes', '2 hours 1 minute', '2 hours 30 minutes', '6 hours', '24 hours', '2 days',
      '2 days 2 hours', '3 days 1 hour 1 minute',
    ]);
    expect(condition({ op: '<=', threshold: 0.025 }, 'percent')).toBe('at or below 2.5%');
  });
});

it('starts a line chart just below its lowest value, and at 0 at the lowest for counts', () => {
  expect(axis([1184, 1190, 1401])[0]).toBe(1100);
  expect(axis([0.0312, 0.0364])[0]).toBe(0.031);
  expect(axis([0, 3])[0]).toBe(0);
  expect(axis([5, 900])[0]).toBe(0);
  expect(axis([-20, 10])[0]).toBeLessThanOrEqual(-20);
  for (const same of [212, 0, -5]) {
    const [low, high] = axis([same, same]);
    expect(low).toBeLessThanOrEqual(same);
    expect(high).toBeGreaterThan(low);
  }
});

it('lists current zone names once, with the person\'s own', () => {
  const zones = timeZones('Asia/Kolkata');
  expect(zones).toContain('UTC');
  expect(zones).not.toContain('Asia/Calcutta');
  expect(new Set(zones).size).toBe(zones.length);
});

it('says when the next digest comes', () => {
  expect(nextDigest({ digestTime: '00:00', timeZone: 'UTC' })).toBe('tomorrow at 00:00');
});
