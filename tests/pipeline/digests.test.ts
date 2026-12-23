import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { metricLink } from '../../src/contracts/paths.ts';
import { deliverDue } from '../../src/pipeline/deliver.ts';
import { queueDigests } from '../../src/pipeline/digests.ts';
import { rollUp } from '../../src/pipeline/retention.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert } from '../helpers/seed.ts';
import { drop, env, fakeMessenger, rows, sendDeps, settings } from './delivery.ts';
import { at, point, world, type World } from './world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(() => drop(t));

const tick = (now: string | Date) => queueDigests(sendDeps(t.db, fakeMessenger().messenger), new Date(now));
const digests = async (w: World, person = w.owner) => (await rows(w, person, 'digest')).length;

/** Ticks every 15 minutes over [from, to]. */
async function ticks(from: string, to: string) {
  for (let now = new Date(from); now <= new Date(to); now = at(15, now)) await tick(now);
}

async function person(zone: string, time = '09:00') {
  const w = await world(t);
  await w.metric();
  await settings(w, w.owner, zone, time);
  return w;
}

describe('when a digest is queued', () => {
  it('queues 09:00 in Asia/Kolkata at 03:30Z, once per local date', async () => {
    const w = await person('Asia/Kolkata');
    await tick('2026-12-10T03:29Z');
    expect(await digests(w)).toBe(0);
    await tick('2026-12-10T03:30Z');
    await tick('2026-12-10T03:30Z');
    await tick('2026-12-10T05:00Z');
    expect(await rows(w, w.owner)).toMatchObject([
      { kind: 'digest', status: 'pending', not_before: new Date('2026-12-10T03:30Z') },
    ]);
    await tick('2026-12-11T03:30Z');
    expect(await digests(w)).toBe(2);
  });

  it('queues one when two workers tick at once', async () => {
    const w = await person('UTC');
    await Promise.all([tick('2026-12-10T09:00Z'), tick('2026-12-10T09:00Z')]);
    expect(await digests(w)).toBe(1);
  });

  it.each<[string, string, string, string, string, string]>([
    ['a time that does not exist', '02:30', '2026-03-08T05:00Z', '2026-03-08T06:30Z', '2026-03-08T07:30Z', '2026-03-09T04:45Z'],
    ['a time that happens twice', '01:30', '2026-11-01T04:00Z', '2026-11-01T05:00Z', '2026-11-01T06:30Z', '2026-11-02T04:45Z'],
  ])('queues exactly one for %s in New York', async (_, time, midnight, early, due, end) => {
    const w = await person('America/New_York', time);
    await ticks(midnight, early);
    expect(await digests(w)).toBe(0);
    await ticks(early, due);
    expect(await digests(w)).toBe(1);
    await ticks(due, end);
    expect(await digests(w)).toBe(1);
  });

  it('sends up to 6 hours late, and skips the day after that', async () => {
    const onTime = await person('UTC');
    await tick('2026-12-10T15:00Z');
    expect(await digests(onTime)).toBe(1);

    const late = await person('UTC');
    await tick('2026-12-10T15:01Z');
    await tick('2026-12-10T23:00Z');
    expect(await digests(late)).toBe(0);
    await tick('2026-12-11T09:00Z');
    expect(await digests(late)).toBe(1);
  });

  it('still sends yesterday evening’s digest after midnight', async () => {
    const w = await person('UTC', '22:00');
    await tick('2026-12-11T02:00Z');
    await tick('2026-12-11T03:00Z');
    expect(await digests(w)).toBe(1);
    await tick('2026-12-11T22:00Z');
    expect(await digests(w)).toBe(2);
  });

  it.each<[string, string, string, string]>([
    ['time zone', 'America/New_York', '09:00', '2026-12-10T14:00Z'],
    ['digest time', 'Asia/Kolkata', '18:00', '2026-12-10T12:30Z'],
  ])('sends no second one for the date after a changed %s', async (_, zone, time, due) => {
    const w = await person('Asia/Kolkata');
    await tick('2026-12-10T03:30Z');
    await settings(w, w.owner, zone, time);
    await tick(due);
    expect(await digests(w)).toBe(1);
  });

  it('queues nothing for invited or removed people', async () => {
    const w = await person('UTC');
    const removed = await w.person('removed');
    await w.run(`UPDATE persons SET status = 'removed' WHERE id = $1`, [removed]);
    const [invited] = await w.run<{ id: string }>(
      `INSERT INTO persons (org_id, email) VALUES ($1, $2) RETURNING id`,
      [w.org, `invited-${w.org}@pipeline.test`],
    );
    await tick('2026-12-10T09:00Z');
    expect(await digests(w, removed)).toBe(0);
    expect(await digests(w, invited!.id)).toBe(0);
  });
});

describe('what a digest says', () => {
  const NOW = new Date('2026-12-10T09:00Z');

  async function metric(w: World, name: string, o: Parameters<World['metric']>[0] = {}) {
    const m = await w.metric({ grain: 'day', owners: [], ...o });
    await w.run('UPDATE metrics SET name = $2 WHERE id = $1', [m.id, name]);
    return m;
  }
  const follow = (w: World, metricId: string, personId: string) =>
    t.db.asOrg(w.org, (tx) => insert(tx, 'subscriptions', { org_id: w.org, person_id: personId, metric_id: metricId }));

  async function send(w: World) {
    const fake = fakeMessenger();
    const deps = sendDeps(t.db, fake.messenger);
    await queueDigests(deps, NOW);
    await deliverDue(deps, NOW);
    expect(fake.to(w.owner)).toHaveLength(1);
    const { msg } = fake.to(w.owner)[0]!;
    const line = (name: string) => msg.lines.filter((l) => l.includes(name)).join('\n');
    return { msg, all: JSON.stringify(msg), line };
  }

  it('groups owned and followed metrics, each once, with the last finished day', async () => {
    const w = await world(t);
    const signups = await metric(w, 'Signups', { owners: [w.owner] });
    const logins = await metric(w, 'Logins');
    const unfollowed = await metric(w, 'Refunds');
    await w.grant(logins.id, w.owner, 1);
    await w.grant(unfollowed.id, w.owner, 1);
    await follow(w, logins.id, w.owner);
    await follow(w, signups.id, w.owner);
    const days = [
      point('2026-12-08T00:00Z', 1000),
      point('2026-12-09T00:00Z', 1300),
      point('2026-12-10T00:00Z', 77),
    ];
    await w.store(signups.id, ...days);
    // As a fetch does: the sparkline reads the daily totals.
    await t.db.asOrg(w.org, (tx) => rollUp(tx, signups.id, days.map((d) => d.ts), NOW));

    const { msg, all, line } = await send(w);
    const text = msg.lines.join('\n');
    expect(text.split('Signups')).toHaveLength(2);
    expect(text.split('Logins')).toHaveLength(2);
    expect(all).not.toContain('Refunds');
    expect(line('Signups')).toContain('1,300');
    expect(line('Signups')).toMatch(/30(\.0+)?\s?%/);
    expect(line('Signups')).not.toContain('early figure');
    expect(all).not.toMatch(/\b77\b/);
    expect(all).toMatch(/[▁▂▃▄▅▆▇█]/);
    expect(all).toContain(metricLink(env.baseUrl, signups.id));
    expect(all).toContain(metricLink(env.baseUrl, logins.id));
    expect(line('Logins')).toContain('no data yet');
    expect(line('Logins')).not.toMatch(/\b0\b/);

    for (const row of await rows(w)) expect(JSON.stringify(row.payload)).not.toMatch(/Signups|Logins|1300|1,300/);
  });

  it('uses the last finished week for a week metric', async () => {
    const w = await world(t);
    const m = await metric(w, 'Signups', { owners: [w.owner], grain: 'week' });
    // Mondays. The week of 12-07 is still running on the 10th.
    await w.store(
      m.id,
      point('2026-11-23T00:00Z', 1000),
      point('2026-11-30T00:00Z', 1500),
      point('2026-12-07T00:00Z', 77),
    );
    const { all, line } = await send(w);
    expect(line('Signups')).toContain('1,500 (+50% vs previous week)');
    expect(line('Signups')).not.toContain('early figure');
    expect(all).not.toMatch(/\b77\b/);
  });

  it('marks a day last read before it had settled as an early figure', async () => {
    const w = await world(t);
    const m = await metric(w, 'Signups', { owners: [w.owner] });
    await w.store(m.id, point('2026-12-09T00:00Z', 90));
    await w.run(`UPDATE datapoints SET created_at = '2026-12-09T23:00Z' WHERE metric_id = $1`, [m.id]);
    const { line } = await send(w);
    expect(line('Signups')).toContain('early figure');
  });

  it('marks a day that has not settled as an early figure', async () => {
    const w = await world(t);
    const m = await metric(w, 'Signups', { owners: [w.owner], settle: 12 * 60 });
    await w.store(m.id, point('2026-12-08T00:00Z', 1000), point('2026-12-09T00:00Z', 1300));
    const { line } = await send(w);
    expect(line('Signups')).toContain('1,300');
    expect(line('Signups')).toContain('early figure');
  });
});
