// The one number the plan gives for speed: Slack is answered within 3 seconds. And one organization's waiting must not
// be felt by another.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '../../src/lib/db.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { type Personas, seedPersonas } from '../helpers/seed.ts';
import { model } from './outside.ts';
import { type App, connectSlack, genericConfig, request, signIn, slackUser, wire } from './world.ts';

vi.mock('@slack/web-api', async (original) => (await import('../slack/fake.ts')).mockWebApi(await original()));

const SLACK_MS = 3000;

let t: TestDb;
let app: App;
beforeAll(async () => {
  t = await createTestDb();
  ({ app } = wire(t));
});
afterAll(() => t?.drop());

async function world() {
  const p = await seedPersonas(t.db);
  // A config the contract knows, so that an admin's answer can be sent.
  await t.db.asOrg(p.org, (tx) => tx.query('UPDATE metric_sources SET config = $1', [genericConfig()]));
  await connectSlack(t.db, p.org, p.priya, p.team);
  await connectSlack(t.db, p.otherOrg, p.outsider, p.otherTeam);
  const user = async (org: string, team: string, id: string) => {
    const [row] = await t.db.asOrg(org, (tx) => tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [id]));
    return slackUser(app, team, row!.email);
  };
  return { p, junior: await user(p.org, p.team, p.junior), outsider: await user(p.otherOrg, p.otherTeam, p.outsider) };
}
const timed = async (act: () => Promise<unknown>) => {
  const from = performance.now();
  await act();
  return performance.now() - from;
};

it('acknowledges every kind of Slack request within 3 seconds while the model hangs', async () => {
  const { p, junior, outsider } = await world();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  model.interpret = () => ({ kind: 'unrelated' });
  model.before = () => held;
  try {
    const free = 'how are we doing?';
    const all = [junior, outsider].flatMap((u) => [
      () => u.raw.dm(free),
      () => u.raw.mention(free),
      () => u.raw.slash(free),
      () => u.raw.click('choose_metric_0', p.signups, `${free.length}:${free}`),
    ]);
    for (const ms of await Promise.all(all.map(timed))) expect(ms).toBeLessThan(SLACK_MS);
    await vi.waitFor(() => expect(model.requests.length).toBeGreaterThan(0), { timeout: 10_000 });
    for (const act of all) expect(await timed(act)).toBeLessThan(SLACK_MS);
  } finally {
    release();
    model.before = async () => {};
    await new Promise((resolve) => setTimeout(resolve, 500)); // the answers still go out
  }
});

type Req = [method: string, path: string, body: unknown];
describe('30 requests of one organization that wait for one row', () => {
  it.each<[string, (p: Personas) => string, (p: Personas, i: number) => Req]>([
    ['a metric, followed', (p) => `SELECT FROM metrics WHERE id = '${p.signups}' FOR UPDATE`, (p) => ['PUT', `/api/metrics/${p.signups}/follow`, {}]],
    ['a metric, edited by an admin', (p) => `SELECT FROM metrics WHERE id = '${p.signups}' FOR UPDATE`, (p) => ['PATCH', `/api/admin/metrics/${p.signups}`, { settleMinutes: 1 }]],
    ['the organization, for a new group', (p) => `SELECT FROM orgs WHERE id = '${p.org}' FOR UPDATE`, (_, i) => ['POST', '/api/admin/groups', { name: `Group ${i}` }]],
  ])('do not hold up another organization: %s', async (_, lock, req) => {
    const { p, outsider } = await world();
    const [cookie, theirs] = [await signIn(t.db, p.priya), await signIn(t.db, p.outsider)];
    const home = async () => expect((await request(app, theirs, 'GET', '/api/home')).status).toBe(200);
    await home();

    // Held by another process, as a long save or the worker would.
    const elsewhere = createDb(t.appUrl);
    let release!: () => void;
    let locked!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    const taken = new Promise<void>((resolve) => (locked = resolve));
    const holding = elsewhere.asOrg(p.org, async (tx) => {
      await tx.query(lock(p));
      locked();
      await until;
    });
    await taken;
    const waiting = Array.from({ length: 30 }, (_, i) => request(app, cookie, ...req(p, i)));
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await timed(home)).toBeLessThan(1500); // some milliseconds alone; seconds when the pool is used up
      expect(await timed(() => outsider.raw.dm('other last-week'))).toBeLessThan(1500);
      expect(await timed(home)).toBeLessThan(1500);
    } finally {
      release();
      await holding;
      await elsewhere.close();
      // Refused or done, but never an error; and the organization is not shut out afterwards.
      const answers = await Promise.all(waiting);
      expect([...new Set(answers.map((r) => r.status))].filter((s) => ![200, 409, 429].includes(s))).toEqual([]);
    }
    expect((await request(app, cookie, ...req(p, 99))).status).toBe(200);
  });
});
