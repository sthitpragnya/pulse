import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalTimeZone, comparisonPeriod, periodTimeZone, resolvePeriod } from '../../src/metrics/periods.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';

type Name = Parameters<typeof resolvePeriod>[0];

const iso = (p: { from: Date; to: Date }) => [p.from.toISOString(), p.to.toISOString()];
const span = (from: string, to: string) => [new Date(from).toISOString(), new Date(to).toISOString()];
const resolve = (name: Name, zone: string, now: string) => resolvePeriod(name, zone, new Date(now));
const hours = (p: { from: Date; to: Date }) => (p.to.getTime() - p.from.getTime()) / 3_600_000;
const compared = (name: Name, mode: 'previous' | 'same-day-last-month', zone: string, now: string) =>
  iso(comparisonPeriod(resolve(name, zone, now), name, mode, zone));

const NOW = '2026-12-22T15:30:00Z'; // a Tuesday

describe('resolvePeriod', () => {
  it.each<[Name, string, string]>([
    ['last-24h', '2026-12-21T15:30Z', NOW],
    ['today', '2026-12-22T00:00Z', NOW],
    ['yesterday', '2026-12-21T00:00Z', '2026-12-22T00:00Z'],
    ['last-7d', '2026-12-15T00:00Z', '2026-12-22T00:00Z'],
    ['last-30d', '2026-11-22T00:00Z', '2026-12-22T00:00Z'],
    ['this-week', '2026-12-21T00:00Z', NOW],
    ['last-week', '2026-12-14T00:00Z', '2026-12-21T00:00Z'],
    ['month-to-date', '2026-12-01T00:00Z', NOW],
    ['last-month', '2026-11-01T00:00Z', '2026-12-01T00:00Z'],
  ])('%s', (name, from, to) => {
    const p = resolve(name, 'UTC', NOW);
    expect(iso(p)).toEqual(span(from, to));
    expect(p.label).toEqual(expect.any(String));
    expect(p.label).not.toBe('');
  });

  it('resolves last week in the given zone', () => {
    expect(iso(resolve('last-week', 'Asia/Kolkata', '2026-12-22T00:00Z'))).toEqual(
      span('2026-12-13T18:30Z', '2026-12-20T18:30Z'),
    );
  });

  it('starts the week on Monday when today is Monday', () => {
    expect(iso(resolve('this-week', 'UTC', '2026-12-21T12:00Z'))).toEqual(span('2026-12-21T00:00Z', '2026-12-21T12:00Z'));
    expect(iso(resolve('last-week', 'UTC', '2026-12-21T12:00Z'))).toEqual(span('2026-12-14T00:00Z', '2026-12-21T00:00Z'));
  });

  it('keeps Sunday in the week that began six days before', () => {
    expect(iso(resolve('this-week', 'UTC', '2026-12-20T12:00Z'))).toEqual(span('2026-12-14T00:00Z', '2026-12-20T12:00Z'));
    expect(iso(resolve('last-week', 'UTC', '2026-12-20T12:00Z'))).toEqual(span('2026-12-07T00:00Z', '2026-12-14T00:00Z'));
  });

  it('takes the weekday from the zone, not from UTC', () => {
    // Sunday 20:00 UTC is already Monday in Kolkata.
    expect(iso(resolve('this-week', 'Asia/Kolkata', '2026-12-20T20:00Z'))).toEqual(
      span('2026-12-20T18:30Z', '2026-12-20T20:00Z'),
    );
  });

  it('has a 23 hour day when New York springs forward', () => {
    const p = resolve('yesterday', 'America/New_York', '2026-03-09T12:00Z');
    expect(iso(p)).toEqual(span('2026-03-08T05:00Z', '2026-03-09T04:00Z'));
    expect(hours(p)).toBe(23);
  });

  it('has a 25 hour day when New York falls back', () => {
    const p = resolve('yesterday', 'America/New_York', '2026-11-02T12:00Z');
    expect(iso(p)).toEqual(span('2026-11-01T04:00Z', '2026-11-02T05:00Z'));
    expect(hours(p)).toBe(25);
  });

  it('keeps last-24h at 24 hours across a clock change', () => {
    expect(hours(resolve('last-24h', 'America/New_York', '2026-03-08T12:00Z'))).toBe(24);
  });

  it('keeps local midnight at both ends of a range that holds a clock change', () => {
    expect(iso(resolve('last-7d', 'America/New_York', '2026-03-10T12:00Z'))).toEqual(
      span('2026-03-03T05:00Z', '2026-03-10T04:00Z'),
    );
  });

  it('handles a half-hour zone with daylight saving', () => {
    // Adelaide goes from +10:30 to +09:30 on 5 April 2026.
    expect(iso(resolve('yesterday', 'Australia/Adelaide', '2026-04-06T00:00Z'))).toEqual(
      span('2026-04-04T13:30Z', '2026-04-05T14:30Z'),
    );
  });
});

describe('comparisonPeriod', () => {
  it.each<[Name, string, string]>([
    ['last-24h', '2026-12-20T15:30Z', '2026-12-21T15:30Z'],
    ['today', '2026-12-21T00:00Z', '2026-12-21T15:30Z'],
    ['yesterday', '2026-12-20T00:00Z', '2026-12-21T00:00Z'],
    ['last-7d', '2026-12-08T00:00Z', '2026-12-15T00:00Z'],
    ['last-30d', '2026-10-23T00:00Z', '2026-11-22T00:00Z'],
    ['this-week', '2026-12-14T00:00Z', '2026-12-15T15:30Z'],
    ['last-week', '2026-12-07T00:00Z', '2026-12-14T00:00Z'],
    ['month-to-date', '2026-11-01T00:00Z', '2026-11-22T15:30Z'],
    ['last-month', '2026-10-01T00:00Z', '2026-11-01T00:00Z'],
  ])('previous %s', (name, from, to) => {
    expect(compared(name, 'previous', 'UTC', NOW)).toEqual(span(from, to));
  });

  it.each(['previous', 'same-day-last-month'] as const)('month-to-date on 31 March never runs into March (%s)', (mode) => {
    expect(compared('month-to-date', mode, 'UTC', '2026-03-31T12:00Z')).toEqual(
      span('2026-02-01T00:00Z', '2026-03-01T00:00Z'),
    );
  });

  it('takes the same days one month earlier', () => {
    expect(compared('yesterday', 'same-day-last-month', 'UTC', NOW)).toEqual(
      span('2026-11-21T00:00Z', '2026-11-22T00:00Z'),
    );
    expect(compared('month-to-date', 'same-day-last-month', 'UTC', NOW)).toEqual(
      span('2026-11-01T00:00Z', '2026-11-22T15:30Z'),
    );
  });

  it('uses the last day of a shorter month for the 31st', () => {
    expect(compared('yesterday', 'same-day-last-month', 'UTC', '2026-04-01T12:00Z')).toEqual(
      span('2026-02-28T00:00Z', '2026-03-01T00:00Z'),
    );
    expect(compared('yesterday', 'same-day-last-month', 'UTC', '2026-06-01T12:00Z')).toEqual(
      span('2026-04-30T00:00Z', '2026-05-01T00:00Z'),
    );
    const today = comparisonPeriod(resolve('today', 'UTC', '2026-03-31T12:00Z'), 'today', 'same-day-last-month', 'UTC');
    expect(today.from.toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(today.to.getTime()).toBeGreaterThanOrEqual(Date.parse('2026-02-28T12:00Z'));
    expect(today.to.getTime()).toBeLessThanOrEqual(Date.parse('2026-03-01T00:00Z'));
  });

  it('compares calendar days, not blocks of 24 hours, across a clock change', () => {
    expect(compared('yesterday', 'previous', 'America/New_York', '2026-03-10T12:00Z')).toEqual(
      span('2026-03-08T05:00Z', '2026-03-09T04:00Z'),
    );
    // Noon to noon on the wall clock.
    expect(compared('today', 'previous', 'America/New_York', '2026-03-09T16:00Z')).toEqual(
      span('2026-03-08T05:00Z', '2026-03-08T16:00Z'),
    );
    expect(compared('yesterday', 'same-day-last-month', 'America/New_York', '2026-04-09T12:00Z')).toEqual(
      span('2026-03-08T05:00Z', '2026-03-09T04:00Z'),
    );
  });
});

describe('periodTimeZone (R22)', () => {
  it.each([
    ['day', 'America/New_York'],
    ['week', 'America/New_York'],
    ['instant', 'Asia/Kolkata'],
  ] as const)('resolves a %s metric in %s', (grain, zone) => {
    expect(periodTimeZone({ grain, timeZone: 'America/New_York' }, 'Asia/Kolkata')).toBe(zone);
  });
});

describe('same-day-last-month at a month boundary', () => {
  it('takes one day for 28 February, not everything up to 1 February', () => {
    expect(compared('yesterday', 'same-day-last-month', 'UTC', '2026-03-01T12:00Z')).toEqual(
      span('2026-01-28T00:00Z', '2026-01-29T00:00Z'),
    );
  });
});

describe('same-day-last-month keeps the length of a multi-day period (R26)', () => {
  it.each<[Name, string, string, string]>([
    ['last-7d', '2026-04-03T12:00Z', '2026-02-24T00:00Z', '2026-03-03T00:00Z'],
    ['last-7d', '2026-03-31T12:00Z', '2026-02-22T00:00Z', '2026-03-01T00:00Z'],
    ['last-30d', '2026-03-31T12:00Z', '2026-01-30T00:00Z', '2026-03-01T00:00Z'],
    ['this-week', '2026-04-01T12:00Z', '2026-02-27T00:00Z', '2026-03-01T12:00Z'],
    ['last-week', '2026-04-06T12:00Z', '2026-02-27T00:00Z', '2026-03-06T00:00Z'],
    ['last-7d', NOW, '2026-11-15T00:00Z', '2026-11-22T00:00Z'],
  ])('%s resolved at %s', (name, now, from, to) => {
    expect(compared(name, 'same-day-last-month', 'UTC', now)).toEqual(span(from, to));
  });

  it('keeps the length when the end of this week falls on a day the month lacks', () => {
    const current = resolve('this-week', 'UTC', '2026-03-31T12:00Z');
    const before = comparisonPeriod(current, 'this-week', 'same-day-last-month', 'UTC');
    expect(hours(before)).toBe(hours(current));
    expect(before.to.getTime()).toBeGreaterThanOrEqual(Date.parse('2026-02-28T12:00Z'));
    expect(before.to.getTime()).toBeLessThanOrEqual(Date.parse('2026-03-01T00:00Z'));
  });

  it('keeps wall-clock days across a clock change', () => {
    expect(compared('last-7d', 'same-day-last-month', 'America/New_York', '2026-04-09T12:00Z')).toEqual(
      span('2026-03-02T05:00Z', '2026-03-09T04:00Z'),
    );
  });
});

describe('canonicalTimeZone (R19)', () => {
  // Every name in this Node's list that Postgres 17 here refuses.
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
  let t: TestDb;
  let known: Set<string>;
  beforeAll(async () => {
    t = await createTestDb();
    const { rows } = await ownerQuery(t.ownerUrl, 'SELECT name FROM pg_timezone_names');
    known = new Set(rows.map((r) => r.name as string));
  });
  afterAll(() => t?.drop());

  it.each(Object.entries(RENAMED))('renames %s to %s', (old, current) => {
    expect(canonicalTimeZone(old)).toBe(current);
  });

  it('keeps current names', () => {
    for (const zone of ['UTC', 'America/New_York', ...Object.values(RENAMED)]) expect(canonicalTimeZone(zone)).toBe(zone);
  });

  it('returns only names the database accepts, for every name Node or a browser may report', () => {
    const names = [...Intl.supportedValuesOf('timeZone'), ...Object.keys(RENAMED), 'UTC', 'Etc/UTC', 'GMT', 'US/Eastern'];
    const bad = names.filter((n) => {
      const c = canonicalTimeZone(n);
      return c === null || !known.has(c);
    });
    expect(bad).toEqual([]);
  });

  it.each(['', 'Mars/Olympus', 'Mars5', '+05:30', "UTC'; DROP TABLE persons; --"])('returns null for %j', (name) => {
    expect(canonicalTimeZone(name)).toBeNull();
  });
});

describe('a part of a day compared with a month earlier (R62)', () => {
  it.each([
    // The month before is too short: its last day, up to the same time.
    ['today', '2026-03-31T12:00Z', '2026-02-28T00:00Z', '2026-02-28T12:00Z'],
    ['today', '2026-03-29T12:00Z', '2026-02-28T00:00Z', '2026-02-28T12:00Z'],
    ['today', '2026-04-15T12:00Z', '2026-03-15T00:00Z', '2026-03-15T12:00Z'],
    ['today', '2026-04-15T00:00Z', '2026-03-15T00:00Z', '2026-03-15T00:00Z'],
    ['last-24h', '2026-03-31T12:00Z', '2026-02-27T12:00Z', '2026-02-28T12:00Z'],
    ['last-24h', '2026-03-01T12:00Z', '2026-01-31T12:00Z', '2026-02-01T12:00Z'],
    ['last-24h', '2026-04-15T12:00Z', '2026-03-14T12:00Z', '2026-03-15T12:00Z'],
  ] as const)('%s at %s', (name, now, from, to) => {
    expect(compared(name, 'same-day-last-month', 'UTC', now)).toEqual(span(from, to));
  });
});
