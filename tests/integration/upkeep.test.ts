// The 15 seconds of a delivery run, and the daily clean-up of Slack's event ids.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { deliverDue, sendsDone, stopSending } from '../../src/pipeline/deliver.ts';
import { queueDigests } from '../../src/pipeline/digests.ts';
import { runRetention } from '../../src/pipeline/retention.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { alerting, fakeMessenger, rows, sendDeps } from '../pipeline/delivery.ts';
import { at, T0, world } from '../pipeline/world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

it('starts no send after 15 seconds; the next run sends the rest, alerts first', async () => {
  const w = await world(t);
  const people = [w.owner];
  while (people.length < 28) people.push(await w.person('reader'));
  await w.metric({ grain: 'day', owners: people, nextRunAt: null });
  const f = fakeMessenger();
  const deps = sendDeps(t.db, f.messenger);
  await queueDigests(deps, T0);
  // The admin has no metric, so no digest worth a send.
  await ownerQuery(t.ownerUrl, `UPDATE outbox SET status = 'skipped' WHERE person_id = '${w.admin}'`);
  const digests = () => rows(w, undefined, 'digest').then((all) => all.filter((r) => r.person_id !== w.admin));
  expect(await digests()).toHaveLength(28);

  // Eight at once, each taking 10 seconds of the test's clock: two rounds of eight fit.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  const started: number[] = [];
  const from = performance.now();
  const send = f.handle;
  f.handle = async (person) => {
    started.push(performance.now() - from);
    await new Promise<void>((resolve) => setTimeout(resolve, 10_000));
    return send(person);
  };
  try {
    let over = false;
    const run = deliverDue(deps, T0).finally(() => (over = true));
    while (!over) {
      await sleep(40); // real time, for the database
      await vi.advanceTimersByTimeAsync(500);
    }
    await run;
  } finally {
    vi.useRealTimers();
    f.handle = send;
  }
  expect(started.length).toBeGreaterThanOrEqual(8);
  // A row taken just before the limit is still composed and sent.
  expect(Math.max(...started)).toBeLessThan(17_000);
  const left = (await digests()).filter((r) => r.status !== 'sent');
  expect(left).toHaveLength(28 - started.length);
  expect(left.length).toBeGreaterThan(8);
  // Untouched, not half taken.
  for (const row of left) expect(row).toMatchObject({ status: 'pending', attempts: 0 });

  const urgent = await alerting(t, w, { nextRunAt: null });
  await urgent.fire(at(1));
  f.calls.length = 0;
  // Eight start together, so "first" is among those: none ends before all eight have begun.
  let eight!: () => void;
  const begun = Promise.race([new Promise<void>((resolve) => (eight = resolve)), sleep(3000)]);
  f.handle = async (person) => {
    if (f.calls.length >= 8) eight();
    await begun;
    return send(person);
  };
  await deliverDue(deps, at(1));
  expect(f.calls).toHaveLength(left.length + 1);
  expect(f.calls.slice(0, 8).some((c) => JSON.stringify(c.msg).includes(`${urgent.name} is 600`))).toBe(true);
  expect((await digests()).every((r) => r.status === 'sent')).toBe(true);
});

it('starts no send once the worker stops, and leaves the rest for the next worker', async () => {
  const w = await world(t);
  const people = [w.owner];
  while (people.length < 20) people.push(await w.person('reader'));
  await w.metric({ grain: 'day', owners: people, nextRunAt: null });
  const f = fakeMessenger();
  const deps = sendDeps(t.db, f.messenger);
  await ownerQuery(t.ownerUrl, `UPDATE outbox SET status = 'skipped'`);
  await queueDigests(deps, T0);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const send = f.handle;
  f.handle = async (person) => (await held, send(person));
  const run = deliverDue(deps, T0);
  await vi.waitFor(() => expect(f.calls).toHaveLength(8), { timeout: 5000 });
  stopSending();
  release();
  await Promise.all([run, sendsDone()]);
  expect(f.calls).toHaveLength(8);
  const all = await rows(w, undefined, 'digest');
  expect(all.filter((r) => r.status === 'sent')).toHaveLength(8);
  expect(all.filter((r) => r.status === 'sending')).toEqual([]);
  // The next worker's run is not stopped.
  await deliverDue(deps, at(1));
  expect((await rows(w, undefined, 'digest')).filter((r) => r.status === 'pending')).toEqual([]);
});

it('forgets Slack’s event ids after a day, in every organization', async () => {
  const now = new Date();
  const orgs = [await world(t), await world(t)];
  for (const w of orgs) {
    for (const [name, hours] of [['old', 25], ['recent', 23], ['new', 0]] as const) {
      await w.run('INSERT INTO slack_events (event_id, org_id, received_at) VALUES ($1, $2, $3)', [
        `${name}-${w.org}`, w.org, new Date(now.getTime() - hours * 3_600_000),
      ]);
    }
  }
  await runRetention(sendDeps(t.db, fakeMessenger().messenger), now);
  for (const w of orgs) {
    // Slack sends an event again for about an hour, so a recent id is still needed.
    const left = await w.run<{ id: string }>(`SELECT split_part(event_id, '-', 1) AS id FROM slack_events ORDER BY 1`);
    expect(left.map((r) => r.id)).toEqual(['new', 'recent']);
  }
});
