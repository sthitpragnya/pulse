import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceError } from '../../src/contracts/connector.ts';
import { log } from '../../src/lib/log.ts';
import { fetchesDone, runFetchTick } from '../../src/pipeline/fetch.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { at, depsFor, fakeSource, point, quiet, T0, world, type World } from './world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(() => quiet(t));

const DAY = 24 * 60;

async function until(done: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 200; i++) {
    if (await done()) return;
    await sleep(25);
  }
  throw new Error('condition was not reached');
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

describe('claiming due sources', () => {
  it('fetches a due source once when two ticks run at once, in every organization', async () => {
    const sources: string[] = [];
    for (const w of [await world(t), await world(t)]) {
      for (let i = 0; i < 3; i++) sources.push((await w.metric()).sourceId);
    }
    const fake = fakeSource(async () => {
      await sleep(100);
      return [];
    });
    const deps = depsFor(t, fake.fetch);
    await Promise.all([runFetchTick(deps, T0), runFetchTick(deps, T0)]);
    for (const id of sources) expect(fake.count(id)).toBe(1);
    expect(fake.calls).toHaveLength(6);
  });

  it('passes the organization and the source to fetchSource', async () => {
    const w = await world(t);
    const m = await w.metric();
    const fake = fakeSource();
    await runFetchTick(depsFor(t, fake.fetch), T0);
    expect(fake.calls).toEqual([{ orgId: w.org, sourceId: m.sourceId, window: expect.anything() }]);
  });

  it('leaves sources that are not due, paused or archived', async () => {
    const w = await world(t);
    await w.metric({ nextRunAt: at(1) });
    await w.metric({ nextRunAt: null, pausedReason: 'paused by an admin' });
    await w.metric({ nextRunAt: null, archivedAt: at(-60) });
    const fake = fakeSource();
    await runFetchTick(depsFor(t, fake.fetch), T0);
    expect(fake.calls).toEqual([]);
  });

  it('runs again one cadence after a success, not before', async () => {
    const w = await world(t);
    const m = await w.metric({ cadence: 300 });
    const fake = fakeSource(() => [point(T0, 1)]);
    const deps = depsFor(t, fake.fetch);
    await runFetchTick(deps, T0);
    expect(await w.source(m.id)).toEqual({
      lease_until: null,
      next_run_at: at(5),
      last_success_at: T0,
      last_error: null,
      consecutive_failures: 0,
    });
    await runFetchTick(deps, at(4));
    expect(fake.calls).toHaveLength(1);
    await runFetchTick(deps, at(5));
    expect(fake.calls).toHaveLength(2);
  });

  it('holds a 5 minute lease, and no row lock, while fetching', async () => {
    const w = await world(t);
    const m = await w.metric();
    let lease: unknown;
    const fake = fakeSource(async ({ sourceId }) => {
      // NOWAIT fails if the claiming transaction is still open.
      const { rows } = await ownerQuery(
        t.ownerUrl,
        `SELECT lease_until FROM metric_sources WHERE id = '${sourceId}' FOR UPDATE NOWAIT`,
      );
      lease = rows[0].lease_until;
      return [point(T0, 1)];
    });
    await runFetchTick(depsFor(t, fake.fetch), T0);
    expect(lease).toEqual(at(5));
    expect((await w.source(m.id)).consecutive_failures).toBe(0);
  });

  it('picks a source up again once the lease of a dead worker has expired', async () => {
    const w = await world(t);
    const m = await w.metric({ leaseUntil: at(5) }); // claimed, then the worker died
    const fake = fakeSource(() => [point(T0, 1)]);
    const deps = depsFor(t, fake.fetch);
    await runFetchTick(deps, at(4));
    expect(fake.calls).toHaveLength(0);
    await runFetchTick(deps, at(6));
    expect(fake.count(m.sourceId)).toBe(1);
    expect(await w.source(m.id)).toMatchObject({ lease_until: null, last_success_at: at(6) });
  });
});

describe('limits and isolation', () => {
  /** Ticks until every source was fetched, recording the most that ran together per key. */
  async function peaks(sources: Map<string, { org: string; connection: string }>) {
    const running = new Map<string, number>();
    const peak = { total: 0, org: 0, connection: 0 };
    const add = (key: string, n: number) => {
      const next = (running.get(key) ?? 0) + n;
      running.set(key, next);
      return next;
    };
    const fake = fakeSource(async ({ sourceId }) => {
      const s = sources.get(sourceId)!;
      peak.total = Math.max(peak.total, add('total', 1));
      peak.org = Math.max(peak.org, add(s.org, 1));
      peak.connection = Math.max(peak.connection, add(s.connection, 1));
      await sleep(250);
      for (const key of ['total', s.org, s.connection]) add(key, -1);
      return [];
    });
    const deps = depsFor(t, fake.fetch);
    for (let i = 0; i < sources.size && fake.calls.length < sources.size; i++) await runFetchTick(deps, T0);
    expect(fake.calls).toHaveLength(sources.size);
    expect(new Set(fake.calls.map((c) => c.sourceId)).size).toBe(sources.size);
    return peak;
  }

  async function sourcesIn(w: World, connections: number, each: number) {
    const out: [string, { org: string; connection: string }][] = [];
    for (let c = 0; c < connections; c++) {
      const connection = await w.connection();
      for (let i = 0; i < each; i++) {
        out.push([(await w.metric({ connection })).sourceId, { org: w.org, connection }]);
      }
    }
    return out;
  }

  it('runs 4 fetches per connection together', async () => {
    const w = await world(t);
    expect(await peaks(new Map(await sourcesIn(w, 1, 10)))).toEqual({ total: 4, org: 4, connection: 4 });
  });

  it('runs 8 per organization together', async () => {
    const w = await world(t);
    expect(await peaks(new Map(await sourcesIn(w, 3, 4)))).toEqual({ total: 8, org: 8, connection: 4 });
  });

  it('runs 20 overall together', async () => {
    const all = [];
    for (let i = 0; i < 4; i++) all.push(...(await sourcesIn(await world(t), 2, 4)));
    expect(await peaks(new Map(all))).toEqual({ total: 20, org: 8, connection: 4 });
  });

  it('stores the others while one source hangs, and fetches it again only after its lease', async () => {
    const a = await world(t);
    const b = await world(t);
    const hanging = await a.metric();
    const others = [
      { w: a, m: await a.metric() },
      { w: a, m: await a.metric() },
      { w: b, m: await b.metric() },
      { w: b, m: await b.metric() },
    ];
    const hang = gate();
    const fake = fakeSource(async ({ sourceId }) => {
      if (sourceId === hanging.sourceId) await hang.wait;
      return [point(T0, 1)];
    });
    const deps = depsFor(t, fake.fetch);
    const first = runFetchTick(deps, T0);
    let second: Promise<void> | undefined;
    let third: Promise<void> | undefined;
    try {
      await until(async () => {
        for (const { w, m } of others) if (!(await w.points(m.id)).length) return false;
        return true;
      });

      second = runFetchTick(deps, at(2));
      await until(() => others.every(({ m }) => fake.count(m.sourceId) === 2));
      expect(fake.count(hanging.sourceId)).toBe(1);

      third = runFetchTick(deps, at(6));
      await until(() => fake.count(hanging.sourceId) === 2);
    } finally {
      hang.open();
      await Promise.all([first, second, third]);
    }
    expect(await a.points(hanging.id)).toEqual([{ ts: T0, value: 1 }]);
  });

  it('keeps a failing source from affecting another organization', async () => {
    const a = await world(t);
    const b = await world(t);
    const bad = await a.metric();
    const good = await b.metric();
    const fake = fakeSource(({ sourceId }) => {
      if (sourceId === bad.sourceId) throw new Error('tool is down');
      return [point(T0, 7)];
    });
    await runFetchTick(depsFor(t, fake.fetch), T0);
    expect(await b.points(good.id)).toEqual([{ ts: T0, value: 7 }]);
    expect((await b.source(good.id)).consecutive_failures).toBe(0);
    expect(await a.source(bad.id)).toMatchObject({ consecutive_failures: 1, lease_until: null, last_success_at: null });
  });

  it('counts points the database refuses as a failed fetch, and stores none of them', async () => {
    const a = await world(t);
    const b = await world(t);
    const bad = await a.metric();
    const good = await b.metric();
    const fake = fakeSource(({ sourceId }) =>
      sourceId === bad.sourceId ? [point(T0, 1), point(at(1), Number.NaN)] : [point(T0, 7)],
    );
    await runFetchTick(depsFor(t, fake.fetch), T0);
    expect(await a.points(bad.id)).toEqual([]);
    expect(await a.source(bad.id)).toMatchObject({ consecutive_failures: 1, lease_until: null, last_success_at: null });
    expect(await b.points(good.id)).toEqual([{ ts: T0, value: 7 }]);
  });
});

describe('storing', () => {
  it('keeps one row per timestamp and replaces a changed value', async () => {
    const w = await world(t);
    const m = await w.metric();
    const fake = fakeSource(() => [point(T0, 1), point(T0, 1)]);
    const deps = depsFor(t, fake.fetch);
    await runFetchTick(deps, T0);
    expect(await w.points(m.id)).toEqual([{ ts: T0, value: 1 }]);
    fake.handle = () => [point(T0, 2)];
    await runFetchTick(deps, at(1));
    expect(await w.points(m.id)).toEqual([{ ts: T0, value: 2 }]);
    expect((await w.source(m.id)).consecutive_failures).toBe(0);
  });

  it.each([
    ['one cadence before the last success', at(-10), at(-15)],
    ['at most 7 days back', at(-30 * DAY), at(-7 * DAY)],
    ['7 days back when it never succeeded', null, at(-7 * DAY)],
  ])('starts the window %s', async (_, lastSuccessAt, from) => {
    const w = await world(t);
    await w.metric({ cadence: 300, lastSuccessAt });
    const fake = fakeSource();
    await runFetchTick(depsFor(t, fake.fetch), T0);
    expect(fake.calls.map((c) => c.window)).toEqual([{ from, to: T0 }]);
  });

  it('evaluates the rules with what it stored', async () => {
    const w = await world(t);
    const m = await w.metric();
    await w.rule(m.id);
    await runFetchTick(depsFor(t, async () => [point(T0, 600)]), T0);
    expect(await w.alerts(m.id)).toMatchObject([{ state: 'firing', value: 600, fired_at: T0 }]);
    expect(await w.outbox()).toMatchObject([{ person_id: w.owner, not_before: T0, status: 'pending' }]);
  });
});

describe('failures', () => {
  const failing = () => {
    throw new Error('tool is down');
  };

  it('tells each owner once after the third failure in a row, and again after a new run of three', async () => {
    const w = await world(t);
    const second = await w.person('second');
    const follower = await w.person('follower');
    const m = await w.metric({ owners: [w.owner, second] });
    await w.grant(m.id, follower, 2);
    const fake = fakeSource(failing);
    const deps = depsFor(t, fake.fetch);

    await runFetchTick(deps, T0);
    await runFetchTick(deps, at(10));
    expect(await w.outbox()).toEqual([]);

    await runFetchTick(deps, at(20));
    const first = await w.outbox();
    expect(first.map((x) => x.person_id).sort()).toEqual([w.owner, second].sort());
    for (const x of first) {
      expect(x).toMatchObject({ kind: 'source_failing', status: 'pending', not_before: at(20) });
      expect(x.dedupe_key.startsWith(`failing:${m.sourceId}:`)).toBe(true);
      expect(x.dedupe_key.endsWith(`:${x.person_id}`)).toBe(true);
      expect(JSON.stringify(x.payload)).not.toContain(m.name);
    }

    await runFetchTick(deps, at(30));
    expect((await w.source(m.id)).consecutive_failures).toBe(4);
    expect(await w.outbox()).toHaveLength(2);

    fake.handle = () => [point(at(40), 1)];
    await runFetchTick(deps, at(40));
    expect(await w.source(m.id)).toMatchObject({ consecutive_failures: 0, last_error: null, last_success_at: at(40) });

    fake.handle = failing;
    for (const minute of [50, 60, 70]) await runFetchTick(deps, at(minute));
    expect(await w.outbox()).toHaveLength(4);
  });

  it('tells owners again after the history was started again, though it never succeeded (R94)', async () => {
    const w = await world(t);
    const m = await w.metric({ owners: [w.owner] });
    const deps = depsFor(t, fakeSource(failing).fetch);
    for (const minute of [0, 10, 20]) await runFetchTick(deps, at(minute));
    expect(await w.outbox()).toHaveLength(1);
    // What Connectors does when the zone changes.
    await w.run(
      `UPDATE metric_sources SET last_success_at = NULL, created_at = $2, next_run_at = $2, consecutive_failures = 0 WHERE metric_id = $1`,
      [m.id, at(30)],
    );
    for (const minute of [30, 40, 50]) await runFetchTick(deps, at(minute));
    expect(await w.outbox()).toHaveLength(2);
  });

  it('stores no response body or secret in lastError', async () => {
    const w = await world(t);
    const m = await w.metric();
    const fake = fakeSource(() => {
      throw new Error('401 {"detail":"BODY-MARKER","echo":"Bearer SECRET-MARKER"}', {
        cause: new Error('CAUSE-MARKER'),
      });
    });
    const deps = depsFor(t, fake.fetch);
    for (const minute of [0, 10, 20]) await runFetchTick(deps, at(minute));
    const source = await w.source(m.id);
    expect(source.last_error).toEqual(expect.any(String));
    expect(source.last_error).not.toBe('');
    expect(JSON.stringify([source, await w.outbox()])).not.toMatch(/MARKER/);
  });

  it('stores the reason of a SourceError (R57)', async () => {
    const w = await world(t);
    const m = await w.metric();
    const fake = fakeSource(() => {
      throw new SourceError('permission denied');
    });
    await runFetchTick(depsFor(t, fake.fetch), T0);
    expect((await w.source(m.id)).last_error).toBe('permission denied');
  });

  it('stores `Fetch failed` for any other error, and logs it (R57)', async () => {
    const w = await world(t);
    const m = await w.metric();
    const error = new Error('unexpected');
    const logged = vi.spyOn(log, 'error').mockImplementation(() => {});
    try {
      const fake = fakeSource(() => {
        throw error;
      });
      await runFetchTick(depsFor(t, fake.fetch), T0);
      expect(logged).toHaveBeenCalledWith('fetch failed', { orgId: w.org, sourceId: m.sourceId, error });
    } finally {
      logged.mockRestore();
    }
    expect((await w.source(m.id)).last_error).toBe('Fetch failed');
  });

  it('gives up on a source that has not answered after 60 seconds', async () => {
    const w = await world(t);
    const m = await w.metric();
    const fake = fakeSource(() => new Promise<never>(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const tick = runFetchTick(depsFor(t, fake.fetch), T0);
      await vi.waitFor(() => expect(fake.calls).toHaveLength(1), { timeout: 30_000 });
      await vi.advanceTimersByTimeAsync(60_000);
      await tick;
    } finally {
      vi.useRealTimers();
    }
    expect(await w.source(m.id)).toMatchObject({ last_error: 'Timed out', lease_until: null });
  });
});

describe('rollups', () => {
  it("keeps each touched day's rollup, in the metric's time zone, once however often it is fetched", async () => {
    const w = await world(t);
    const m = await w.metric({ zone: 'Asia/Kolkata' });
    const fake = fakeSource(() => [point('2026-12-09T18:00Z', 2), point('2026-12-09T19:00Z', 3), point(T0, 5)]);
    const deps = depsFor(t, fake.fetch);
    await runFetchTick(deps, T0);
    await runFetchTick(deps, at(1));
    const rows = await w.run(
      'SELECT day, avg, sum, last, min, max, count FROM rollups_daily WHERE metric_id = $1 ORDER BY day',
      [m.id],
    );
    expect(rows).toEqual([
      { day: '2026-12-09', avg: 2, sum: 2, last: 2, min: 2, max: 2, count: 1 },
      { day: '2026-12-10', avg: 4, sum: 8, last: 5, min: 3, max: 5, count: 2 },
    ]);
  });
});

describe('a fetch tick started while another still runs', () => {
  it('counts the limits across both, and fetchesDone waits for them', async () => {
    const w = await world(t);
    for (let i = 0; i < 6; i++) await w.metric();
    const hang = gate();
    const fake = fakeSource(async () => {
      await hang.wait;
      return [];
    });
    const deps = depsFor(t, fake.fetch);
    const ticks = [runFetchTick(deps, T0)];
    let done = false;
    let waiting: Promise<void> | undefined;
    try {
      await until(() => fake.calls.length === 4);
      ticks.push(runFetchTick(deps, T0));
      waiting = fetchesDone().then(() => void (done = true));
      await sleep(200);
      expect(fake.calls).toHaveLength(4);
      expect(done).toBe(false);
    } finally {
      hang.open();
      await Promise.all([...ticks, waiting]);
    }
    expect(done).toBe(true);
  });
});

describe('backing off', () => {
  it('waits longer after each failure, counted from when the fetch ended', async () => {
    const w = await world(t);
    const m = await w.metric({ cadence: 60 });
    const deps = depsFor(t, async () => {
      await sleep(200);
      throw new SourceError('down');
    });
    let now = T0;
    for (let failure = 1; failure <= 12; failure++) {
      await runFetchTick(deps, now);
      const next = (await w.source(m.id)).next_run_at!;
      const wait = next.getTime() - now.getTime() - Math.min(failure, 10) * 60_000;
      expect(wait).toBeGreaterThanOrEqual(190); // the time the fetch took
      expect(wait).toBeLessThan(30_000);
      now = next;
    }
  });
});

describe('old points', () => {
  it('rolls up a day past the raw limit once, and never recomputes it', async () => {
    const w = await world(t);
    const m = await w.metric();
    const fake = fakeSource(() => [point('2026-01-05T10:00Z', 4)]);
    const deps = depsFor(t, fake.fetch);
    const rollups = () => w.run('SELECT day, sum, count FROM rollups_daily WHERE metric_id = $1', [m.id]);
    await runFetchTick(deps, T0);
    expect(await rollups()).toEqual([{ day: '2026-01-05', sum: 4, count: 1 }]);
    fake.handle = () => [point('2026-01-05T11:00Z', 9)];
    await runFetchTick(deps, at(1));
    expect(await rollups()).toEqual([{ day: '2026-01-05', sum: 4, count: 1 }]);
  });
});
