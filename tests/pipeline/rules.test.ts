import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SourceError } from '../../src/contracts/connector.ts';
import { runFetchTick, runStaleTick } from '../../src/pipeline/fetch.ts';
import { evaluateRules } from '../../src/pipeline/rules.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { at, depsFor, fakeSource, point, quiet, T0, world, type MetricOpts, type World } from './world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(() => quiet(t));

const evaluate = (w: World, metricId: string, now: Date) => t.db.asOrg(w.org, (tx) => evaluateRules(tx, metricId, now));

/** A metric with one rule (`> 500` unless told otherwise). `add` stores a point and evaluates at `now`. */
async function setup(rule: Record<string, unknown> = {}, opts: MetricOpts = {}) {
  const w = await world(t);
  const m = await w.metric(opts);
  const ruleId = await w.rule(m.id, rule);
  return {
    w,
    m,
    ruleId,
    async add(ts: Date | string, value: number, now: Date = new Date(ts)) {
      await w.store(m.id, point(ts, value));
      await evaluate(w, m.id, now);
    },
    states: async () => (await w.alerts(m.id)).map((a) => a.state),
    keys: async () => (await w.outbox()).map((x) => x.dedupe_key),
  };
}

const fired = (alertId: string, personId: string) => `alert:${alertId}:fired:${personId}`;
const resolved = (alertId: string, personId: string) => `alert:${alertId}:resolved:${personId}`;

describe('threshold rules', () => {
  it.each([
    ['>', 501, true],
    ['>', 500, false],
    ['<', 499, true],
    ['<', 500, false],
    ['>=', 500, true],
    ['>=', 499, false],
    ['<=', 500, true],
    ['<=', 501, false],
  ])('%s 500 with %d fires: %s', async (op, value, fires) => {
    const s = await setup({ op });
    await s.add(T0, value);
    expect(await s.states()).toEqual(fires ? ['firing'] : []);
  });

  it.each([
    ['<', 0, 0, false],
    ['<=', 0, 0, true],
    ['>', 0, 0, false],
    ['>', 0, 1, true],
    ['<', 0, -1, true],
  ])('%s threshold %d with %d fires: %s', async (op, threshold, value, fires) => {
    const s = await setup({ op, threshold });
    await s.add(T0, value);
    expect(await s.states()).toEqual(fires ? ['firing'] : []);
  });

  it('does nothing for a metric with no data', async () => {
    const s = await setup({ op: '<', threshold: 1200 });
    await evaluate(s.w, s.m.id, T0);
    expect(await s.states()).toEqual([]);
    expect(await s.keys()).toEqual([]);
  });

  it('fires once a breach has lasted for_minutes', async () => {
    const s = await setup({ for_minutes: 5 });
    await s.add(T0, 600);
    await s.add(at(2), 600);
    expect(await s.states()).toEqual([]);
    await s.add(at(5), 600);
    const [alert] = await s.w.alerts(s.m.id);
    expect(alert).toMatchObject({ state: 'firing', value: 600, fired_at: at(5), resolved_at: null });
    expect(await s.w.outbox()).toMatchObject([
      { person_id: s.w.owner, dedupe_key: fired(alert!.id, s.w.owner), not_before: at(5), status: 'pending' },
    ]);
  });

  it('starts counting again after a dip', async () => {
    const s = await setup({ for_minutes: 5 });
    await s.add(T0, 600);
    await s.add(at(2), 400);
    await s.add(at(5), 600);
    expect(await s.states()).toEqual([]);
  });

  it('does not take one old point as a lasting breach', async () => {
    const s = await setup({ for_minutes: 5 });
    await s.add(T0, 600, at(30));
    expect(await s.states()).toEqual([]);
  });

  it('keeps one alert while in breach and resolves it below the threshold', async () => {
    const s = await setup();
    await s.add(T0, 600);
    const [alert] = await s.w.alerts(s.m.id);
    await s.w.sent(fired(alert!.id, s.w.owner), T0);
    await s.add(at(1), 700);
    await evaluate(s.w, s.m.id, at(2));
    expect(await s.states()).toEqual(['firing']);
    expect(await s.keys()).toHaveLength(1);

    await s.add(at(3), 400);
    await evaluate(s.w, s.m.id, at(4));
    expect(await s.w.alerts(s.m.id)).toMatchObject([{ id: alert!.id, state: 'resolved', resolved_at: at(3) }]);
    const messages = await s.w.outbox();
    expect(messages).toHaveLength(2);
    expect(messages.find((x) => x.dedupe_key === resolved(alert!.id, s.w.owner))).toMatchObject({
      person_id: s.w.owner,
      status: 'pending',
      not_before: at(3),
    });
    for (const x of messages) {
      expect(JSON.stringify(x.payload)).not.toContain(s.m.name);
      expect(JSON.stringify(x.payload)).not.toMatch(/\b(600|700|400)\b/);
    }
  });

  it('holds a new alert back until 30 minutes after the last message, and cancels it if it resolves first', async () => {
    const s = await setup();
    const me = s.w.owner;
    const latest = async () => (await s.w.alerts(s.m.id)).at(-1)!;
    const message = async (key: string) => (await s.w.outbox()).find((x) => x.dedupe_key === key);

    await s.add(T0, 600);
    await s.w.sent(fired((await latest()).id, me), T0);
    await s.add(at(5), 400);

    await s.add(at(10), 600);
    const second = await latest();
    expect(second.state).toBe('firing');
    expect(await message(fired(second.id, me))).toMatchObject({ status: 'pending', not_before: at(30) });

    await s.add(at(15), 400);
    expect((await latest()).state).toBe('resolved');
    expect(await message(fired(second.id, me))).toMatchObject({ status: 'skipped' });
    expect(await message(resolved(second.id, me))).toBeUndefined();

    // The cancelled message was never sent, so the cooldown still counts from T0.
    await s.add(at(20), 600);
    const third = await latest();
    expect(await message(fired(third.id, me))).toMatchObject({ status: 'pending', not_before: at(30) });
  });

  it('sends at once when the cooldown is over', async () => {
    const s = await setup();
    await s.add(T0, 600);
    await s.w.sent(fired((await s.w.alerts(s.m.id))[0]!.id, s.w.owner), T0);
    await s.add(at(5), 400);
    await s.add(at(31), 600);
    const second = (await s.w.alerts(s.m.id))[1]!;
    expect((await s.w.outbox()).find((x) => x.dedupe_key === fired(second.id, s.w.owner))).toMatchObject({
      not_before: at(31),
    });
  });

  it('counts the cooldown per rule', async () => {
    const s = await setup();
    const other = await s.w.rule(s.m.id, { threshold: 800 });
    await s.add(T0, 600);
    await s.w.sent(fired((await s.w.alerts(s.m.id))[0]!.id, s.w.owner), T0);
    await s.add(at(5), 900);
    const alert = (await s.w.alerts(s.m.id)).find((a) => a.rule_id === other)!;
    expect((await s.w.outbox()).find((x) => x.dedupe_key === fired(alert.id, s.w.owner))).toMatchObject({
      not_before: at(5),
    });
  });
});

describe('day and week metrics', () => {
  const below = { op: '<', threshold: 1200 };

  it('does not judge today', async () => {
    const s = await setup(below, { grain: 'day' });
    await s.w.store(s.m.id, point('2026-12-09T00:00Z', 1300), point('2026-12-10T00:00Z', 90));
    await evaluate(s.w, s.m.id, T0);
    expect(await s.states()).toEqual([]);
  });

  it.each<[string, string, number, string, string]>([
    ['UTC, with settling time', 'UTC', 480, '2026-12-09T00:00:00Z', '2026-12-10T08:00:00Z'],
    ['Asia/Kolkata', 'Asia/Kolkata', 60, '2026-12-09T18:30:00Z', '2026-12-10T19:30:00Z'],
    ['New York, 23 hour day', 'America/New_York', 0, '2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z'],
    ['New York, 25 hour day', 'America/New_York', 0, '2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z'],
  ])('judges a day only once it has ended and settled: %s', async (_, zone, settle, day, ready) => {
    const s = await setup(below, { grain: 'day', zone, settle });
    await s.w.store(s.m.id, point(day, 90));
    await evaluate(s.w, s.m.id, at(-1, new Date(ready)));
    expect(await s.states()).toEqual([]);
    await evaluate(s.w, s.m.id, new Date(ready));
    expect(await s.states()).toEqual(['firing']);
  });

  it('judges a week only once it has ended and settled', async () => {
    const s = await setup(below, { grain: 'week', settle: 60 });
    await s.w.store(s.m.id, point('2026-12-07T00:00Z', 90)); // a Monday
    await evaluate(s.w, s.m.id, new Date('2026-12-14T00:59Z'));
    expect(await s.states()).toEqual([]);
    await evaluate(s.w, s.m.id, new Date('2026-12-14T01:00Z'));
    expect(await s.states()).toEqual(['firing']);
  });

  it('waits for a late day, fires once, and resolves on a revision without duplicates', async () => {
    const s = await setup(below, { grain: 'day', settle: 480, nextRunAt: new Date('2026-12-10T07:00Z') });
    const fake = fakeSource(() => [point('2026-12-08T00:00Z', 1300), point('2026-12-10T00:00Z', 5)]);
    const deps = depsFor(t, fake.fetch);
    const tick = (time: string) => runFetchTick(deps, new Date(`2026-12-10T${time}Z`));

    await tick('07:00');
    await tick('08:00'); // yesterday has settled but not arrived
    expect(await s.states()).toEqual([]);

    fake.handle = () => [point('2026-12-09T00:00Z', 1100), point('2026-12-10T00:00Z', 9)];
    await tick('09:00');
    await tick('10:00');
    expect(await s.states()).toEqual(['firing']);
    expect(await s.keys()).toHaveLength(1);
    expect(await s.w.points(s.m.id)).toHaveLength(3);

    const [alert] = await s.w.alerts(s.m.id);
    await s.w.sent(fired(alert!.id, s.w.owner), new Date('2026-12-10T09:00Z'));
    fake.handle = () => [point('2026-12-09T00:00Z', 1250)];
    await tick('11:00');
    await tick('12:00');
    expect(await s.w.alerts(s.m.id)).toMatchObject([{ id: alert!.id, state: 'resolved' }]);
    expect((await s.keys()).sort()).toEqual(
      [fired(alert!.id, s.w.owner), resolved(alert!.id, s.w.owner)].sort(),
    );
    expect(await s.w.points(s.m.id)).toHaveLength(3);
  });
});

describe('stale rules', () => {
  const stale = { kind: 'stale' };
  const tick = (now: Date) => runStaleTick(depsFor(t), now);

  it('fires after stale_minutes without a successful update', async () => {
    const s = await setup(stale, { lastSuccessAt: T0 });
    await tick(at(59));
    expect(await s.states()).toEqual([]);
    await tick(at(61));
    await tick(at(62));
    const alerts = await s.w.alerts(s.m.id);
    expect(alerts).toMatchObject([{ state: 'firing', value: null, fired_at: at(61) }]);
    expect(await s.w.outbox()).toMatchObject([
      { person_id: s.w.owner, dedupe_key: fired(alerts[0]!.id, s.w.owner), not_before: at(61) },
    ]);
  });

  it('counts from creation for a source that never succeeded', async () => {
    const young = await setup(stale, { createdAt: at(-30), nextRunAt: at(-1) });
    const old = await setup(stale, { createdAt: at(-61), nextRunAt: at(-1) });
    await tick(T0);
    expect(await young.states()).toEqual([]);
    expect(await old.states()).toEqual(['firing']);
  });

  it('goes by the last success, not by the newest timestamp', async () => {
    const s = await setup(stale, { grain: 'day', lastSuccessAt: at(-1) });
    await s.w.store(s.m.id, point('2026-12-01T00:00Z', 1));
    await tick(T0);
    expect(await s.states()).toEqual([]);
  });

  it('resolves on the next success', async () => {
    const s = await setup(stale, { lastSuccessAt: at(-90), nextRunAt: at(-1) });
    await tick(T0);
    const [alert] = await s.w.alerts(s.m.id);
    expect(alert!.state).toBe('firing');
    await s.w.sent(fired(alert!.id, s.w.owner), T0);

    // The same old day again: still a successful update.
    await runFetchTick(depsFor(t, async () => [point('2026-12-01T00:00Z', 1)]), at(1));
    await tick(at(1));
    expect(await s.w.alerts(s.m.id)).toMatchObject([{ id: alert!.id, state: 'resolved' }]);
    expect(await s.keys()).toContain(resolved(alert!.id, s.w.owner));
  });

  it.each<[string, MetricOpts]>([
    ['paused', { pausedReason: 'connection removed', nextRunAt: null }],
    ['archived', { archivedAt: at(-60), nextRunAt: null }],
  ])('stays quiet for a %s source', async (_, opts) => {
    const s = await setup(stale, { ...opts, lastSuccessAt: at(-600) });
    await tick(T0);
    expect(await s.states()).toEqual([]);
    expect(await s.keys()).toEqual([]);
  });

  it('raises one alert when two workers tick at once', async () => {
    const a = await setup(stale, { lastSuccessAt: at(-90), nextRunAt: at(-1) });
    const b = await setup(stale, { lastSuccessAt: at(-90), nextRunAt: at(-1) });
    await Promise.all([tick(T0), tick(T0)]);
    for (const s of [a, b]) {
      expect(await s.states()).toEqual(['firing']);
      expect(await s.keys()).toHaveLength(1);
    }
  });
});

describe('recipients', () => {
  it('sends default rules to the owners and personal rules to their person only', async () => {
    const s = await setup();
    const group = await s.w.person('member');
    const follower = await s.w.person('follower');
    await s.w.run(
      `WITH g AS (INSERT INTO groups (org_id, name) VALUES ($1, 'Owners') RETURNING id),
         m AS (INSERT INTO person_groups (org_id, person_id, group_id) SELECT $1, $2, id FROM g)
       INSERT INTO grants (org_id, who_kind, group_id, metric_id, level, granted_by)
       SELECT $1, 'group', id, $3, 3, $4 FROM g`,
      [s.w.org, group, s.m.id, s.w.admin],
    );
    await s.w.grant(s.m.id, follower, 2);
    const personal = await s.w.rule(s.m.id, { person_id: follower, threshold: 100 });

    await s.add(T0, 200);
    expect((await s.w.outbox()).map((x) => x.person_id)).toEqual([follower]);

    await s.add(at(1), 600);
    const alerts = await s.w.alerts(s.m.id);
    const own = alerts.find((a) => a.rule_id === personal)!;
    const shared = alerts.find((a) => a.rule_id === s.ruleId)!;
    expect((await s.keys()).sort()).toEqual(
      [fired(own.id, follower), fired(shared.id, s.w.owner), fired(shared.id, group)].sort(),
    );
  });

  it('sends nothing to an owner who lost access or was removed', async () => {
    const lost = await setup();
    await lost.w.run('DELETE FROM grants WHERE person_id = $1', [lost.w.owner]);
    await lost.add(T0, 600);
    expect(await lost.keys()).toEqual([]);

    const removed = await setup();
    await removed.w.run(`UPDATE persons SET status = 'removed' WHERE id = $1`, [removed.w.owner]);
    await removed.add(T0, 600);
    expect(await removed.keys()).toEqual([]);
  });

  it('sends nothing for a personal rule whose person lost access', async () => {
    const s = await setup({ threshold: 10_000 });
    const person = await s.w.person('former');
    await s.w.grant(s.m.id, person, 2);
    await s.w.rule(s.m.id, { person_id: person });
    await s.w.run('DELETE FROM grants WHERE person_id = $1', [person]);
    await s.add(T0, 600);
    expect(await s.keys()).toEqual([]);
  });

  it('sends no "resolved" to someone who lost access since it fired', async () => {
    const s = await setup();
    await s.add(T0, 600);
    const [alert] = await s.w.alerts(s.m.id);
    await s.w.sent(fired(alert!.id, s.w.owner), T0);
    await s.w.run('DELETE FROM grants WHERE person_id = $1', [s.w.owner]);
    await s.add(at(1), 400);
    expect(await s.states()).toEqual(['resolved']);
    expect(await s.keys()).toEqual([fired(alert!.id, s.w.owner)]);
  });

  it('raises nothing for an archived metric', async () => {
    const s = await setup({}, { archivedAt: at(-60), nextRunAt: null });
    await s.add(T0, 600);
    expect(await s.states()).toEqual([]);
    expect(await s.keys()).toEqual([]);
  });
});

describe('review fixes', () => {
  // New York put its clocks back on 2026-11-01: that day ends at 05:00Z, and so does the week from 10-26.
  // Both settle at 13:00Z on 11-02. The value was last read the evening before.
  it.each([
    ['day', 'returns nothing', '2026-11-01T04:00Z'],
    ['day', 'fails', '2026-11-01T04:00Z'],
    ['week', 'returns nothing', '2026-10-26T04:00Z'],
    ['week', 'fails', '2026-10-26T04:00Z'],
  ] as const)('does not judge a %s value read before it settled when the fetch %s', async (grain, how, ts) => {
    const read = new Date('2026-11-01T23:00Z');
    const later = new Date('2026-11-02T13:05Z');
    const s = await setup({ op: '<', threshold: 1200 }, { grain, zone: 'America/New_York', settle: 480, nextRunAt: read });
    await s.w.rule(s.m.id, { kind: 'stale', stale_minutes: 100_000 }); // has the stale tick look at this metric
    const fake = fakeSource(() => [point(ts, 90)]);
    const deps = depsFor(t, fake.fetch);
    await runFetchTick(deps, read);
    fake.handle = () => {
      if (how === 'fails') throw new Error('tool is down');
      return [];
    };
    await runFetchTick(deps, later);
    await runStaleTick(deps, later);
    expect(await s.states()).toEqual([]);

    // The same value, read again now: that does count.
    fake.handle = () => [point(ts, 90)];
    await runFetchTick(deps, at(20, later));
    expect(await s.states()).toEqual(['firing']);
  });

  async function personal(level: number) {
    const s = await setup({ threshold: 10_000 });
    const person = await s.w.person('follower');
    await s.w.grant(s.m.id, person, level);
    await s.w.rule(s.m.id, { person_id: person });
    return { ...s, person };
  }

  it('opens no alert for a personal rule below level 2, and fires once access returns', async () => {
    const s = await personal(1);
    await s.add(T0, 600);
    expect(await s.states()).toEqual([]);
    expect(await s.keys()).toEqual([]);
    await s.w.grant(s.m.id, s.person, 2);
    await s.add(at(1), 600);
    expect(await s.states()).toEqual(['firing']);
    expect(await s.keys()).toHaveLength(1);
  });

  it('closes a personal alert quietly when its person drops below level 2', async () => {
    const s = await personal(2);
    await s.add(T0, 600);
    await s.w.run('UPDATE grants SET level = 1 WHERE person_id = $1', [s.person]);
    await s.add(at(1), 600);
    expect(await s.states()).toEqual(['resolved']);
    expect(await s.w.outbox()).toMatchObject([{ kind: 'alert_fired', status: 'skipped' }]);
  });

  it('finds earlier messages by their dedupe key, not by their payload', async () => {
    const s = await setup();
    await s.add(T0, 600);
    const [first] = await s.w.alerts(s.m.id);
    await s.w.sent(fired(first!.id, s.w.owner), T0);
    await s.w.run(`UPDATE outbox SET payload = '{}'`);
    await s.add(at(5), 400);
    expect(await s.keys()).toContain(resolved(first!.id, s.w.owner));
    await s.add(at(10), 600);
    const second = (await s.w.alerts(s.m.id))[1]!;
    expect((await s.w.outbox()).find((x) => x.dedupe_key === fired(second.id, s.w.owner))).toMatchObject({
      not_before: at(30),
    });
  });

  it('counts a message still on its way towards the cooldown', async () => {
    const s = await setup();
    await s.add(T0, 600);
    await s.add(at(2), 400);
    await s.add(at(4), 600);
    const second = (await s.w.alerts(s.m.id))[1]!;
    expect((await s.w.outbox()).find((x) => x.dedupe_key === fired(second.id, s.w.owner))).toMatchObject({
      not_before: at(30),
    });
  });

  it('does not count for_minutes across a gap in the data', async () => {
    const s = await setup({ for_minutes: 5 });
    await s.add(at(-24 * 60), 900);
    await s.add(T0, 900);
    expect(await s.states()).toEqual([]);
    for (const minute of [1, 2, 3, 4]) await s.add(at(minute), 900);
    expect(await s.states()).toEqual([]);
    await s.add(at(5), 900);
    expect(await s.states()).toEqual(['firing']);
  });

  it('gives a source that is due again one cadence before calling it stale', async () => {
    const s = await setup({ kind: 'stale' }, { lastSuccessAt: at(-600), nextRunAt: T0, cadence: 300 });
    await runStaleTick(depsFor(t), at(4));
    expect(await s.states()).toEqual([]);
    await runStaleTick(depsFor(t), at(5));
    expect(await s.states()).toEqual(['firing']);
  });

  it('calls a failing source stale however long it now waits', async () => {
    const s = await setup({ kind: 'stale' }, { lastSuccessAt: at(-600), nextRunAt: T0 });
    await runFetchTick(depsFor(t, async () => Promise.reject(new SourceError('permission denied'))), T0);
    await runStaleTick(depsFor(t), T0);
    expect(await s.states()).toEqual(['firing']);
  });

  it('raises nothing for a source paused while it was being fetched', async () => {
    const s = await setup();
    await runFetchTick(
      depsFor(t, async () => {
        await s.w.run(`UPDATE metric_sources SET paused_reason = 'paused', next_run_at = NULL WHERE metric_id = $1`, [
          s.m.id,
        ]);
        return [point(T0, 600)];
      }),
      T0,
    );
    expect(await s.w.points(s.m.id)).toHaveLength(1);
    expect(await s.states()).toEqual([]);
    expect(await s.keys()).toEqual([]);
  });

  it('leaves out a rule that is being deleted during the evaluation', async () => {
    const s = await setup();
    await s.w.store(s.m.id, point(T0, 600));
    let commit!: () => void;
    let deleted!: () => void;
    const held = new Promise<void>((resolve) => (commit = resolve));
    const gone = new Promise<void>((resolve) => (deleted = resolve));
    const deleting = t.db.asOrg(s.w.org, async (tx) => {
      await tx.query('DELETE FROM rules WHERE id = $1', [s.ruleId]);
      deleted();
      await held;
    });
    await gone;
    const evaluating = evaluate(s.w, s.m.id, T0);
    await sleep(300);
    commit();
    await Promise.all([deleting, evaluating]);
    expect(await s.states()).toEqual([]);
  });
});

describe('the last settled period is always read again (R73)', () => {
  // New York put its clocks back on 2026-11-01. The day that began then and the week from 10-26 both end at
  // 05:00Z on 11-02 and, with 8 hours to settle, are ready at 13:00Z.
  const ready = new Date('2026-11-02T13:00Z');
  const HOUR = 60;
  const DAY = 24 * HOUR;
  /** When each day or week begins: the rows of a tool that only answers for the window asked for. */
  const rows = {
    day: ['10-31T04', '11-01T04', '11-02T05', '11-03T05', '11-04T05', '11-05T05'],
    week: ['10-19T04', '10-26T04', '11-02T05'],
  };

  // `low` is the one period below the threshold: the last settled one when the alert is due.
  it.each([
    ['day', 'an hour', 'up', HOUR, '11-01T04'],
    ['day', 'a day', 'up', DAY, '11-01T04'],
    ['week', 'an hour', 'up', HOUR, '10-26T04'],
    ['week', 'a day', 'up', DAY, '10-26T04'],
    ['day', 'an hour', 'down', HOUR, '11-03T05'],
    ['day', 'a day', 'down', DAY, '11-03T05'],
    ['week', 'an hour', 'down', HOUR, '10-26T04'],
    ['week', 'a day', 'down', DAY, '10-26T04'],
  ] as const)('judges a %s metric fetched once %s, with the source %s', async (grain, _, source, minutes, low) => {
    // Daily ticks at 05:00Z, hourly ones on the hour.
    const start = new Date('2026-11-01T05:00Z');
    const back = new Date('2026-11-05T05:00Z');
    const s = await setup(
      { op: '<', threshold: 1200 },
      { grain, zone: 'America/New_York', settle: 480, cadence: minutes * 60, nextRunAt: start },
    );
    let now = start;
    const deps = depsFor(t, async (_org, _id, { from, to }) => {
      // Down from before the period ends until a few days after.
      if (source === 'down' && now > at(DAY / 2, start) && now < back) throw new SourceError('down');
      return rows[grain]
        .map((begins) => point(`2026-${begins}:00Z`, begins === low ? 90 : 1300))
        .filter((p) => p.ts >= from && p.ts <= to);
    });
    const due = source === 'down' ? back : ready;
    for (; now < at(minutes, due); now = at(minutes, now)) await runFetchTick(deps, now);
    const alerts = await s.w.alerts(s.m.id);
    expect(alerts).toMatchObject([{ state: 'firing', value: 90 }]);
    expect(alerts[0]!.fired_at >= due && alerts[0]!.fired_at <= at(minutes, due)).toBe(true);
  });
});

describe('for_minutes and the spacing of the points (R73)', () => {
  const hourly = async (forMinutes: number, hours: number[]) => {
    const s = await setup({ for_minutes: forMinutes }, { cadence: 300 });
    const rows = hours.map((h) => point(at(h * 60), 900));
    let now = T0;
    const deps = depsFor(t, async (_org, _id, { from, to }) => rows.filter((p) => p.ts >= from && p.ts <= to));
    return {
      ...s,
      /** Polls every 5 minutes up to `hour`. */
      async poll(hour: number) {
        for (; now <= at(hour * 60); now = at(5, now)) await runFetchTick(deps, now);
      },
    };
  };

  it('holds for hourly points polled every 5 minutes', async () => {
    const s = await hourly(60, [0, 1, 2, 3]);
    await s.poll(2);
    expect(await s.states()).toEqual(['firing']);
  });

  it('still ends a run at an outage in the middle of it', async () => {
    const s = await hourly(240, [0, 1, 2, 3, 10, 11, 12, 13, 14]);
    await s.poll(13);
    expect(await s.states()).toEqual([]);
    await s.poll(14);
    expect(await s.states()).toEqual(['firing']);
  });

  it('takes one or two points as no usual spacing', async () => {
    const s = await setup({ for_minutes: 60 }, { cadence: 300 });
    await s.add(at(-24 * 60), 900);
    expect(await s.states()).toEqual([]);
    await s.add(T0, 900);
    expect(await s.states()).toEqual([]);
    await s.add(at(5), 900);
    expect(await s.states()).toEqual([]);
  });
});

describe('the cooldown lookup', () => {
  it('finds the outbox rows through the dedupe_key index', async () => {
    const s = await setup();
    await s.w.store(s.m.id, point(T0, 600));
    let lookup: [string, unknown[] | undefined] | undefined;
    await t.db.asOrg(s.w.org, (tx) =>
      evaluateRules(
        {
          query: (sql, params) => {
            if (sql.includes('claimed_at')) lookup = [sql, params];
            return tx.query(sql, params);
          },
        },
        s.m.id,
        T0,
      ),
    );
    const plan = await t.db.asOrg(s.w.org, async (tx) => {
      await tx.query('SET LOCAL enable_seqscan = off'); // the table is too small to need an index otherwise
      return tx.query(`EXPLAIN ${lookup![0]}`, lookup![1]);
    });
    expect(JSON.stringify(plan)).toMatch(/Index Cond: [^"]*dedupe_key/);
  });
});
