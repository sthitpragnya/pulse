import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { metricLink } from '../../src/contracts/paths.ts';
import { deliverDue, sendsDone } from '../../src/pipeline/deliver.ts';
import { queueDigests } from '../../src/pipeline/digests.ts';
import { render } from '../../src/pipeline/render.ts';
import { evaluateRules } from '../../src/pipeline/rules.ts';
import { runFetchTick } from '../../src/pipeline/fetch.ts';
import { SourceError } from '../../src/contracts/connector.ts';
import { randomUUID } from 'node:crypto';
import { testApp } from '../helpers/app.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { createAccount, insert } from '../helpers/seed.ts';
import { log as appLog } from '../../src/lib/log.ts';
import { alerting, drop, env, fakeMessenger, revoke, rows, sendDeps, spyDb, type Query } from './delivery.ts';
import { at, depsFor, point, quiet, T0, world, type World } from './world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(async () => {
  await drop(t);
  await quiet(t);
});

const fake = () => {
  const m = fakeMessenger();
  return { ...m, fake: m, run: (now: Date, db = t.db) => deliverDue(sendDeps(db, m.messenger), now) };
};
const broken = (extra: object = {}) => async () => {
  throw Object.assign(new Error('slack is down'), extra);
};
const only = async (w: World, kind: string) => (await rows(w, w.owner, kind))[0]!;

/** An organization whose owner has one fired alert waiting. */
async function fired() {
  const w = await world(t);
  const m = await alerting(t, w);
  await m.fire();
  return { w, m };
}

/** An organization whose owner has a `source_failing` message waiting. */
async function failing() {
  const w = await world(t);
  const m = await w.metric();
  const deps = depsFor(t, async () => {
    throw new SourceError('permission denied');
  });
  for (const minute of [0, 10, 20]) await runFetchTick(deps, at(minute));
  return { w, m };
}

describe('sending', () => {
  it('sends an alert with its value and link, and keeps where and when', async () => {
    const { w, m } = await fired();
    const f = fake();
    await f.run(T0);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ personId: w.owner, thread: undefined });
    const all = JSON.stringify(f.calls[0]!.msg);
    expect(all).toContain(m.name);
    expect(all).toMatch(/\b600\b/);
    expect(all).toContain(metricLink(env.baseUrl, m.id));
    const row = await only(w, 'alert_fired');
    expect(row).toMatchObject({ status: 'sent', claimed_at: T0, slack_channel: `D-${w.owner}`, slack_ts: '1.0' });
    await f.run(at(10));
    expect(f.calls).toHaveLength(1);
  });

  it('leaves a message that is not due yet', async () => {
    const { w } = await fired();
    const f = fake();
    await f.run(at(-1));
    expect(f.calls).toEqual([]);
    expect((await only(w, 'alert_fired')).status).toBe('pending');
  });

  it('sends once when two workers deliver at once', async () => {
    await fired();
    await fired();
    const f = fake();
    await Promise.all([f.run(T0), f.run(T0)]);
    expect(f.calls).toHaveLength(2);
  });

  it('takes a message claimed by a crashed worker after 5 minutes', async () => {
    const { w } = await fired();
    await w.run(`UPDATE outbox SET status = 'sending', claimed_at = $1, attempts = 1`, [T0]);
    const f = fake();
    await f.run(at(4));
    expect(f.calls).toEqual([]);
    await f.run(at(6));
    expect(f.calls).toHaveLength(1);
    expect((await only(w, 'alert_fired')).status).toBe('sent');
  });

  it('retries after 1, 5 and 15 minutes, then gives up', async () => {
    const { w } = await fired();
    const f = fake();
    f.fake.handle = broken();
    let now = T0;
    for (const [i, wait] of [1, 5, 15].entries()) {
      await f.run(now);
      expect(await only(w, 'alert_fired')).toMatchObject({ status: 'pending', attempts: i + 1, not_before: at(wait, now) });
      await f.run(at(wait - 0.5, now));
      expect(f.calls).toHaveLength(i + 1);
      now = at(wait, now);
    }
    await f.run(now);
    expect(await only(w, 'alert_fired')).toMatchObject({ status: 'failed', attempts: 4 });
    await f.run(at(120, now));
    expect(f.calls).toHaveLength(4);
  });

  it('waits as long as retryAfter says', async () => {
    const { w } = await fired();
    const f = fake();
    f.fake.handle = broken({ retryAfter: 600 });
    await f.run(T0);
    expect(await only(w, 'alert_fired')).toMatchObject({ status: 'pending', not_before: at(10) });
    await f.run(at(9));
    expect(f.calls).toHaveLength(1);
  });

  it('does not retry someone who cannot be reached', async () => {
    const { w } = await fired();
    const f = fake();
    f.fake.handle = async () => ({ undeliverable: 'no Slack identity' });
    await f.run(T0);
    await f.run(at(60));
    expect(f.calls).toHaveLength(1);
    expect(['skipped', 'failed']).toContain((await only(w, 'alert_fired')).status);
  });

  it('sends to the others when one recipient fails, or one row cannot be rendered', async () => {
    const all = [await fired(), await fired(), await fired()];
    await all[0]!.w.run(`UPDATE outbox SET payload = '{"alertId":"nonsense"}'`);
    const f = fake();
    const ok = f.fake.handle;
    f.fake.handle = (person) => (person === all[1]!.w.owner ? broken()() : ok(person));
    await f.run(T0);
    expect(f.to(all[2]!.w.owner)).toHaveLength(1);
    expect((await only(all[2]!.w, 'alert_fired')).status).toBe('sent');
    expect((await only(all[1]!.w, 'alert_fired')).status).toBe('pending');
  });
});

describe('access at the moment of sending', () => {
  const dropped: [string, (w: World, metricId: string) => Promise<unknown>][] = [
    ['access revoked', (w, id) => revoke(w, id, w.owner)],
    ['the person removed', (w) => w.run(`UPDATE persons SET status = 'removed' WHERE id = $1`, [w.owner])],
    ['the metric archived', (w, id) => w.run('UPDATE metrics SET archived_at = $2 WHERE id = $1', [id, T0])],
    [
      'the source paused',
      (w, id) =>
        w.run(`UPDATE metric_sources SET paused_reason = 'connection removed', next_run_at = NULL WHERE metric_id = $1`, [
          id,
        ]),
    ],
  ];

  it.each(dropped)('drops a fired alert with %s', async (_, change) => {
    const { w, m } = await fired();
    await change(w, m.id);
    const f = fake();
    await f.run(T0);
    expect(f.calls).toEqual([]);
    expect((await only(w, 'alert_fired')).status).toBe('skipped');
  });

  it.each(dropped)('drops a "resolved" with %s', async (_, change) => {
    const { w, m } = await fired();
    const f = fake();
    await f.run(T0);
    await m.resolve(at(1));
    await change(w, m.id);
    await f.run(at(1));
    expect(f.calls).toHaveLength(1);
    expect((await only(w, 'alert_resolved')).status).toBe('skipped');
  });

  it('leaves a revoked metric out of a digest, and skips a digest left empty', async () => {
    const w = await world(t);
    const gone = await w.metric();
    const kept = await w.metric();
    const other = await world(t);
    const lone = await other.metric();
    const f = fake();
    await queueDigests(sendDeps(t.db, f.messenger), T0);
    await revoke(w, gone.id, w.owner);
    await revoke(other, lone.id, other.owner);
    await f.run(T0);
    const [sent] = f.to(w.owner);
    expect(JSON.stringify(sent!.msg)).toContain(kept.name);
    expect(JSON.stringify(sent!.msg)).not.toContain(gone.name);
    expect(JSON.stringify(sent!.msg)).not.toContain(gone.id);
    expect(f.to(other.owner)).toEqual([]);
    for (const row of await rows(other, other.owner, 'digest')) expect(row.status).toBe('skipped');
  });

  it('sends a removed person no digest queued before', async () => {
    const w = await world(t);
    await w.metric();
    const f = fake();
    await queueDigests(sendDeps(t.db, f.messenger), T0);
    await w.run(`UPDATE persons SET status = 'removed' WHERE id = $1`, [w.owner]);
    await f.run(T0);
    expect(f.to(w.owner)).toEqual([]);
  });

  it('renders as the recipient, and nothing for someone who may not see it', async () => {
    const { w, m } = await fired();
    const stranger = await w.person('stranger');
    const elsewhere = await world(t);
    const { payload } = await only(w, 'alert_fired');
    const as = (person: string) => t.db.asPerson(person, (tx) => render(tx, 'alert_fired', payload));
    expect(JSON.stringify(await as(w.owner))).toContain(m.name);
    for (const person of [stranger, w.admin, elsewhere.owner]) expect(await as(person)).toBeNull();

    const log: Query[] = [];
    await fake().run(T0, spyDb(t.db, log));
    expect(log.some((q) => q.role === 'person' && q.id === w.owner)).toBe(true);
    expect(log.filter((q) => q.role !== 'person' && /datapoints|rollups_daily/i.test(q.sql))).toEqual([]);
  });
});

describe('resolved', () => {
  it('follows the thread of the "fired" message', async () => {
    const { w, m } = await fired();
    const f = fake();
    await f.run(T0);
    await m.resolve(at(1));
    await f.run(at(1));
    expect(f.calls[1]).toMatchObject({ personId: w.owner, thread: { channel: `D-${w.owner}`, ts: '1.0' } });
    expect(JSON.stringify(f.calls[1]!.msg)).toContain(m.name);
  });

  it.each(['skipped', 'failed'])('is skipped when the "fired" message was %s', async (status) => {
    const { w, m } = await fired();
    await m.resolve(at(1)); // queues "resolved" while "fired" is still due
    await w.run(`UPDATE outbox SET status = $1 WHERE kind = 'alert_fired'`, [status]);
    const f = fake();
    await f.run(at(1));
    expect(f.calls).toEqual([]);
    expect((await only(w, 'alert_resolved')).status).toBe('skipped');
  });

  it('waits for a "fired" message that is still on its way', async () => {
    const { w, m } = await fired();
    await w.run(`UPDATE outbox SET status = 'sending', claimed_at = $1, attempts = 1`, [T0]);
    await m.resolve(at(1));
    const f = fake();
    await f.run(at(1));
    expect(f.calls).toEqual([]);
    expect((await only(w, 'alert_resolved')).status).toBe('pending');

    for (const minute of [6, 12, 30]) await f.run(at(minute));
    expect(f.calls.map((c) => c.thread)).toEqual([undefined, { channel: `D-${w.owner}`, ts: '1.0' }]);
  });
});

describe('a failing source', () => {
  it('tells the owner the reason, read only after their level was checked', async () => {
    const { m } = await failing();
    const log: Query[] = [];
    const f = fake();
    await f.run(at(20), spyDb(t.db, log));
    expect(f.calls).toHaveLength(1);
    expect(JSON.stringify(f.calls[0]!.msg)).toContain('permission denied');
    expect(JSON.stringify(f.calls[0]!.msg)).toContain(m.name);
    const read = log.findIndex((q) => q.role === 'org' && /last_error/.test(q.sql));
    expect(read).toBeGreaterThan(-1);
    expect(log.slice(0, read).some((q) => q.role === 'person')).toBe(true);
  });

  it.each([
    ['no access any more', 0],
    ['only View left', 1],
  ])('does not even read the reason for someone with %s', async (_, level) => {
    const { w, m } = await failing();
    await revoke(w, m.id, w.owner);
    if (level) await w.grant(m.id, w.owner, level);
    const log: Query[] = [];
    const f = fake();
    await f.run(at(20), spyDb(t.db, log));
    expect(f.calls).toEqual([]);
    expect((await only(w, 'source_failing')).status).toBe('skipped');
    expect(log.filter((q) => /last_error/.test(q.sql))).toEqual([]);
  });
});

describe('a send that hangs', () => {
  // First here: the next test leaves a send that never answers, which nothing can wait out.
  it('is waited for at shutdown, and its result recorded', async () => {
    const { w } = await fired();
    const f = fake();
    let answer!: (result: { channel: string; ts: string }) => void;
    f.fake.handle = () => new Promise((resolve) => (answer = resolve));
    let done = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let waiting: Promise<void>;
    try {
      const run = f.run(T0);
      waiting = sendsDone().then(() => void (done = true));
      await vi.waitFor(() => expect(f.calls).toHaveLength(1), { timeout: 30_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      await run;
    } finally {
      vi.useRealTimers();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done).toBe(false);
    answer({ channel: 'D-stop', ts: '1.1' });
    await waiting;
    expect((await only(w, 'alert_fired')).status).toBe('sent');
  });

  it('does not hold up the others, and is taken up again only after 5 minutes', async () => {
    const all = [await fired(), await fired(), await fired()];
    const f = fake();
    const ok = f.fake.handle;
    const stuck = all[0]!.w.owner;
    f.fake.handle = (person) => (person === stuck ? new Promise<never>(() => {}) : ok(person));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const run = f.run(T0);
      await vi.waitFor(
        async () => {
          for (const { w } of all.slice(1)) expect((await only(w, 'alert_fired')).status).toBe('sent');
          expect(f.to(stuck)).toHaveLength(1);
        },
        { timeout: 30_000 },
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(await only(all[0]!.w, 'alert_fired')).toMatchObject({ status: 'sending', attempts: 1 });
    f.fake.handle = ok;
    await f.run(at(4));
    expect(f.to(stuck)).toHaveLength(1);
    await f.run(at(6));
    expect(f.to(stuck)).toHaveLength(2);
    expect((await only(all[0]!.w, 'alert_fired')).status).toBe('sent');
  });

  it('records a result that arrives after the timeout, and so sends once', async () => {
    const { w } = await fired();
    const f = fake();
    let answer!: (result: { channel: string; ts: string }) => void;
    f.fake.handle = () => new Promise((resolve) => (answer = resolve));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const run = f.run(T0);
      await vi.waitFor(() => expect(f.calls).toHaveLength(1), { timeout: 30_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      await run;
    } finally {
      vi.useRealTimers();
    }
    answer({ channel: 'D-late', ts: '9.9' });
    await vi.waitFor(async () => expect((await only(w, 'alert_fired')).status).toBe('sent'), { timeout: 30_000 });
    await f.run(at(10));
    expect(f.calls).toHaveLength(1);
  });

  it('tries once more to record a send whose record was cut off, so that it does not go out again', async () => {
    const { w } = await fired();
    const f = fake();
    let cut = 0;
    const db = spyDb(t.db, [], (sql) => sql.includes('slack_ts = $6') && cut++ === 0);
    await f.run(T0, db);
    expect(cut).toBe(2);
    expect(await only(w, 'alert_fired')).toMatchObject({ status: 'sent', slack_ts: '1.0' });
    await f.run(at(10));
    expect(f.calls).toHaveLength(1);
  });

  it('gives up on a row that never answers', async () => {
    const { w } = await fired();
    await w.run(`UPDATE outbox SET status = 'sending', claimed_at = $1, attempts = 4`, [T0]);
    const f = fake();
    await f.run(at(6));
    expect(f.calls).toEqual([]);
    expect((await only(w, 'alert_fired')).status).toBe('failed');
  });
});

describe('an invited owner', () => {
  it('gets messages only once active', async () => {
    const w = await world(t);
    const [invited] = await w.run<{ id: string }>('INSERT INTO persons (org_id, email) VALUES ($1, $2) RETURNING id', [
      w.org,
      `invited-${w.org}@pipeline.test`,
    ]);
    const m = await alerting(t, w);
    const { app } = testApp({ db: t.db, as: { accountId: randomUUID(), personId: w.owner, orgId: w.org } });
    const res = await app.request(`/api/metrics/${m.id}/owners/${invited!.id}`, { method: 'PUT' });
    expect(res.status).toBe(200);

    await m.fire();
    expect(await rows(w, invited!.id)).toEqual([]);

    const account = await createAccount(t.db, `joined-${w.org}@pipeline.test`);
    await w.run(`UPDATE persons SET status = 'active', account_id = $2 WHERE id = $1`, [invited!.id, account]);
    await m.resolve(at(1));
    await m.fire(at(2));
    expect(await rows(w, invited!.id)).toMatchObject([{ kind: 'alert_fired', status: 'pending' }]);
  });
});

describe('a rate limit (R87)', () => {
  /** A messenger that takes 50 messages a minute of the given clock, and says how long to wait. */
  function limited(f: ReturnType<typeof fake>, clock: () => Date) {
    const ok = f.fake.handle;
    const used = new Map<number, number>();
    f.fake.handle = async (person) => {
      const now = clock().getTime();
      const minute = Math.floor(now / 60_000);
      const n = (used.get(minute) ?? 0) + 1;
      used.set(minute, n);
      if (n > 50) throw Object.assign(new Error('rate limited'), { retryAfter: 60 - (now % 60_000) / 1000 });
      return ok(person);
    };
  }

  it('costs no attempt, loses no digest, and lets an alert pass the burst', async () => {
    const w = await world(t);
    const m = await alerting(t, w);
    await t.db.asOrg(w.org, async (tx) => {
      for (let i = 0; i < 299; i++) {
        const [p] = await tx.query<{ id: string }>(
          `INSERT INTO persons (org_id, account_id, email, status) VALUES ($1, NULL, $2, 'invited') RETURNING id`,
          [w.org, `p${i}-${w.org}@pipeline.test`],
        );
        const account = await createAccount(t.db, `a${i}-${w.org}@pipeline.test`);
        await tx.query(`UPDATE persons SET status = 'active', account_id = $2 WHERE id = $1`, [p!.id, account]);
        await insert(tx, 'subscriptions', { org_id: w.org, person_id: p!.id, metric_id: m.id });
        await insert(tx, 'grants', {
          org_id: w.org,
          granted_by: w.admin,
          who_kind: 'person',
          person_id: p!.id,
          metric_id: m.id,
          level: 1,
        });
      }
    });
    await queueDigests(sendDeps(t.db, fake().messenger), T0);
    await w.run(`UPDATE outbox SET status = 'skipped' WHERE person_id = $1`, [w.admin]);
    expect((await rows(w, undefined, 'digest')).filter((r) => r.status === 'pending')).toHaveLength(300);

    const f = fake();
    let now = T0;
    limited(f, () => now);
    const fired = at(0.25);
    let sentAt: Date | undefined;
    for (; now <= at(10); now = at(0.25, now)) {
      if (now.getTime() === fired.getTime()) await m.fire(fired);
      await f.run(now);
      if (!sentAt && now >= fired && (await rows(w, undefined, 'alert_fired'))[0]?.status === 'sent') sentAt = now;
    }
    expect(sentAt! <= at(2, fired)).toBe(true);
    const all = await rows(w);
    expect(all.filter((r) => r.kind === 'digest' && r.status === 'sent')).toHaveLength(300);
    expect(Math.max(...all.map((r) => r.attempts))).toBe(1);
  });

  it('makes a refused alert wait for retryAfter, not the usual minute, at no cost', async () => {
    const { w } = await fired();
    const f = fake();
    f.fake.handle = broken({ retryAfter: 20 });
    await f.run(T0);
    expect(await only(w, 'alert_fired')).toMatchObject({ status: 'pending', attempts: 0, not_before: at(1 / 3) });
  });

  it('holds back everything else waiting for that organization, and no other', async () => {
    const limitedOrg = await fired();
    const other = await fired();
    await queueDigests(sendDeps(t.db, fake().messenger), T0);
    const f = fake();
    const ok = f.fake.handle;
    f.fake.handle = (person) => (person === limitedOrg.w.owner ? broken({ retryAfter: 600 })() : ok(person));
    // Not due yet, so not tried now: it waits out the limit all the same.
    await limitedOrg.w.run(`UPDATE outbox SET not_before = $1 WHERE kind = 'digest' AND person_id = $2`, [
      at(5),
      limitedOrg.w.owner,
    ]);
    await f.run(T0);
    for (const row of await rows(limitedOrg.w)) {
      if (row.status === 'pending') expect(row.not_before).toEqual(at(10));
    }
    expect((await only(limitedOrg.w, 'digest')).not_before).toEqual(at(10));
    expect((await only(other.w, 'alert_fired')).status).toBe('sent');
  });
});

describe('what a message says', () => {
  it('skips a digest queued more than 6 hours ago', async () => {
    const w = await world(t);
    await w.metric();
    const f = fake();
    await queueDigests(sendDeps(t.db, f.messenger), T0);
    await f.run(at(26 * 60));
    expect(f.to(w.owner)).toEqual([]);
    expect((await only(w, 'digest')).status).toBe('skipped');
  });

  it('keeps the limit the alert fired on, whatever the rule says later', async () => {
    const { w } = await fired();
    await w.run('UPDATE rules SET threshold = 1000');
    const f = fake();
    await f.run(T0);
    expect(f.calls[0]!.msg.lines).toEqual([expect.stringContaining('is 600, above 500.')]);
    expect(JSON.stringify(f.calls[0]!.msg)).not.toContain('1,000');
  });

  it('says the condition in the metric’s unit, fired and resolved', async () => {
    const w = await world(t);
    const m = await w.metric();
    await w.run(`UPDATE metrics SET unit = 'currency:USD', name = 'MRR' WHERE id = $1`, [m.id]);
    await w.rule(m.id, { op: '<', threshold: 1000 });
    const judge = async (now: Date, value: number) => {
      await w.store(m.id, point(now, value));
      await t.db.asOrg(w.org, (tx) => evaluateRules(tx, m.id, now));
    };
    const f = fake();
    await judge(T0, 600);
    await f.run(T0);
    await judge(at(1), 1200);
    await f.run(at(1));
    expect(f.calls.map((c) => c.msg.lines)).toEqual([['MRR is $600.00, below $1,000.00.'], ['MRR is back to normal. The alert was: below $1,000.00.']]);
  });

  it('says how long a stale rule waited, though the rule was edited since', async () => {
    const w = await world(t);
    const m = await w.metric({ lastSuccessAt: at(-90) });
    await w.rule(m.id, { kind: 'stale' });
    await t.db.asOrg(w.org, (tx) => evaluateRules(tx, m.id, at(5)));
    await w.run('UPDATE rules SET stale_minutes = 5');
    const f = fake();
    await f.run(at(5));
    expect(f.calls[0]!.msg.lines).toEqual([`${m.name} has had no update for 60 minutes.`]);
  });

  it('says a time in full (R104)', async () => {
    const w = await world(t);
    const m = await w.metric({ lastSuccessAt: at(-200) });
    await w.rule(m.id, { kind: 'stale', stale_minutes: 150 });
    await t.db.asOrg(w.org, (tx) => evaluateRules(tx, m.id, at(5)));
    const f = fake();
    await f.run(at(5));
    expect(f.calls[0]!.msg.lines).toEqual([`${m.name} has had no update for 2 hours 30 minutes.`]);
  });

  it('keeps the value that went with the condition once the rule is edited', async () => {
    const { w, m } = await fired();
    await w.run('UPDATE rules SET threshold = 100');
    await w.store(m.id, point(at(1), 300));
    await t.db.asOrg(w.org, (tx) => evaluateRules(tx, m.id, at(1)));
    const f = fake();
    await f.run(at(1));
    expect(f.calls[0]!.msg.lines).toEqual([`${m.name} is 600, above 500.`]);
  });

  it('says for how long a failing source has been silent', async () => {
    const w = await world(t);
    await w.metric({ lastSuccessAt: at(-100) });
    const deps = depsFor(t, async () => {
      throw new SourceError('permission denied');
    });
    for (const minute of [0, 10, 20]) await runFetchTick(deps, at(minute));
    const f = fake();
    await f.run(at(20));
    expect(f.calls[0]!.msg.lines.join(' ')).toContain('has not updated for 2 hours');
  });

  it('logs why a message could not be delivered', async () => {
    await fired();
    const f = fake();
    f.fake.handle = async () => ({ undeliverable: 'no Slack identity' });
    const logged = vi.spyOn(appLog, 'error').mockImplementation(() => {});
    try {
      await f.run(T0);
      expect(logged).toHaveBeenCalledWith('message undeliverable', expect.objectContaining({ reason: 'no Slack identity' }));
    } finally {
      logged.mockRestore();
    }
  });
});

describe('the number of queries', () => {
  async function digestQueries(metrics: number) {
    await drop(t);
    const w = await world(t);
    for (let i = 0; i < metrics; i++) await w.metric({ grain: 'day' });
    const f = fake();
    await queueDigests(sendDeps(t.db, f.messenger), T0);
    // Digests were queued for every organization in this database: keep only this one.
    await ownerQuery(t.ownerUrl, `UPDATE outbox SET status = 'skipped' WHERE person_id <> '${w.owner}'`);
    const log: Query[] = [];
    await f.run(T0, spyDb(t.db, log));
    expect(f.calls).toHaveLength(1);
    return log.length;
  }

  it('does not grow with the number of metrics in a digest', async () => {
    const one = await digestQueries(1);
    expect(await digestQueries(6)).toBe(one);
  });
});
