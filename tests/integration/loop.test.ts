// Exit criteria 1 and 4, through the routes, the worker and Slack as they are wired.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { formatValue } from '../../src/metrics/format.ts';
import { fetchesDone } from '../../src/pipeline/fetch.ts';
import { createWorker } from '../../src/worker/run.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { type Personas, seedPersonas } from '../helpers/seed.ts';
import { slack } from '../slack/helpers.ts';
import { model, tool } from './outside.ts';
import { type App, connectSlack, genericConfig, ok, request, signIn, slackUser, wire } from './world.ts';

vi.mock('@slack/web-api', async (original) => (await import('../slack/fake.ts')).mockWebApi(await original()));
vi.mock('../../src/connectors/safeFetch.ts', () => import('./outside.ts'));

let t: TestDb;
let deps: AppDeps;
let app: App;
beforeAll(async () => {
  t = await createTestDb();
  ({ deps, app } = wire(t));
});
afterEach(() => void vi.useRealTimers());
afterAll(() => t?.drop());

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../connectors/fixtures/ga4-${name}.json`, import.meta.url), 'utf8'));
const ZONE = 'America/Los_Angeles'; // of the fixtures
const localDate = (at: Date, zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(at);

/** Google, with the fixture's days moved so that its newest is yesterday, and three events. */
function google(url: string, init: any): { status?: number; body: unknown } {
  if (url === 'https://oauth2.googleapis.com/token') return { body: fixture('token') };
  if (!url.endsWith('/properties/100200300:runReport')) return { status: 404, body: {} };
  const q = JSON.parse(init.body);
  const dimensions: string[] = q.dimensions.map((d: any) => d.name);
  const report = fixture('run-report-dau');
  const today = Date.parse(localDate(new Date(), ZONE));
  const newestFirst = report.rows.toSorted((a: any, b: any) => b.dimensionValues[0].value.localeCompare(a.dimensionValues[0].value));
  const wanted: string[] | undefined = q.dimensionFilter?.filter.inListFilter.values;
  const EVENTS: Record<string, number> = { sign_up: 1234, view: 400, click: 50 };
  const rows = newestFirst.flatMap((row: any, i: number) => {
    const date = new Date(today - (i + 1) * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
    if (q.metrics[0].name === 'activeUsers') return [{ dimensionValues: dimensions.map(() => ({ value: date })), metricValues: row.metricValues }];
    const events = Object.entries(EVENTS).filter(([name]) => !wanted || wanted.includes(name));
    const cells = dimensions.includes('eventName') ? events : [['', events.reduce((sum, [, n]) => sum + n, 0)] as const];
    return cells.map(([name, n]) => ({
      dimensionValues: dimensions.map((d) => ({ value: d === 'date' ? date : name })),
      metricValues: [{ value: String(n - i) }],
    }));
  });
  return { body: { ...report, rows, rowCount: rows.length } };
}

const admin = async (p: Personas) => {
  const cookie = await signIn(t.db, p.priya);
  return (method: string, path: string, body?: unknown) => ok(request(app, cookie, method, path, body));
};
const emailOf = async (p: Personas, id: string) =>
  (await t.db.asOrg(p.org, (tx) => tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [id])))[0]!.email;
const text = (calls: typeof slack.calls) => calls.map((c) => JSON.stringify(c.args)).join('\n');

/** Two organizations, with nothing due but what the test adds. */
async function seeded() {
  await ownerQuery(t.ownerUrl, `UPDATE metric_sources SET next_run_at = NULL; UPDATE outbox SET status = 'skipped' WHERE status = 'pending'`);
  const p = await seedPersonas(t.db);
  await ownerQuery(t.ownerUrl, `DELETE FROM metric_sources WHERE org_id = '${p.org}'; UPDATE outbox SET status = 'skipped' WHERE org_id = '${p.org}'`);
  await connectSlack(t.db, p.org, p.priya, p.team);
  return p;
}

it('gives a product manager a digest of Google Analytics metrics, and an answer about each in Slack (criterion 1)', async () => {
  tool.answer = async (url, init) => google(url, init);
  const p = await seeded();
  const priya = await admin(p);
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const { connection } = await priya('POST', '/api/admin/connections', {
    kind: 'ga4',
    name: 'Product site',
    credentials: {
      propertyId: '100200300',
      serviceAccountJson: JSON.stringify({
        type: 'service_account', client_email: `reader-${p.tag}@invented-project.iam.gserviceaccount.com`, private_key: privateKey,
      }),
    },
  });
  expect(connection.status).toBe('connected');

  // The three templates, as an admin picks them.
  const { connectors } = await priya('GET', '/api/admin/connectors');
  const { metricTemplates } = connectors.find((c: any) => c.kind === 'ga4');
  const ids: string[] = [];
  for (const { id, name, description, unit, grain, rollup, cadenceSeconds, settleMinutes, config } of metricTemplates) {
    const whole = id === 'click-through' ? { ...config, numeratorEvent: 'click', denominatorEvent: 'view' } : config;
    const { metric } = await priya('POST', '/api/admin/metrics', {
      name, description, unit, grain, rollup, cadenceSeconds, settleMinutes, config: whole, connectionId: connection.id, ownerIds: [p.pm],
    });
    expect(metric.timeZone).toBe(ZONE);
    ids.push(metric.id);
  }
  const values = { 'Daily active users': '131', 'Sign-ups': '1,234', 'Click-through rate': formatValue(50 / 400, 'percent') };
  expect(metricTemplates.map((m: any) => m.name).sort()).toEqual(Object.keys(values).sort());

  // The digest is due in 5 minutes; the worker reads the metrics before then.
  const start = new Date(Date.now() + 1000);
  const digestTime = new Date(start.getTime() + 5 * 60_000).toISOString().slice(11, 16);
  await ok(request(app, await signIn(t.db, p.pm), 'PATCH', '/api/me/settings', { timeZone: 'UTC', digestTime }));
  const pm = slackUser(app, p.team, await emailOf(p, p.pm));
  const toPm = () => slack.sent().filter((c) => c.args.channel === pm.dmChannel);
  const worker = createWorker(deps);
  await worker.tick(start);
  await fetchesDone();
  expect(toPm()).toEqual([]);
  await worker.tick(new Date(start.getTime() + 6 * 60_000));
  expect(toPm()).toHaveLength(1);
  const digest = text(toPm());
  for (const [i, [name, value]] of Object.entries(values).entries()) {
    expect(digest).toContain(`${name}: ${value}`);
    expect(digest).toContain(`/metrics/${ids[metricTemplates.findIndex((m: any) => m.name === name)]}|Open>`);
    expect(i).toBeLessThan(3);
  }
  // One a day, however often the worker looks.
  await worker.tick(new Date(start.getTime() + 7 * 60_000));
  expect(toPm()).toHaveLength(1);
  await worker.stop();

  for (const [name, value] of Object.entries(values)) {
    const before = slack.calls.length;
    await pm.dm(`${name} yesterday`);
    expect(text(slack.calls.slice(before).filter((c) => c.method === 'chat.update'))).toMatch(
      new RegExp(`${name}, yesterday[^:]*: ${value.replaceAll('.', '\\.')}`),
    );
  }

  // And in their own words, through the model.
  const signups = ids[metricTemplates.findIndex((m: any) => m.id === 'signups')]!;
  model.interpret = () => ({ kind: 'query', metricIds: [signups], period: 'yesterday' });
  model.answer = (n, [r]) =>
    n === 0
      ? [{ name: 'compare', input: { metricId: signups, period: 'yesterday', comparison: 'previous' } }]
      : `{{${r.metric.nameRef}}} came to {{${r.value.ref}}} {{${r.period.ref}}}.`;
  const before = slack.calls.length;
  await pm.mention('how many people joined?');
  expect(text(slack.calls.slice(before).filter((c) => c.method === 'chat.postEphemeral'))).toContain('Sign-ups came to 1,234 yesterday');
});

it('brings a crossed threshold to the owner’s Slack within 2 minutes, though another tool hangs (criterion 4)', async () => {
  const p = await seeded();
  const priya = await admin(p);
  const { connection } = await priya('POST', '/api/admin/connections', { kind: 'generic', name: 'Live', credentials: { token: 'invented' } });
  const metric = async (url: string, rules: object[] = []) =>
    (
      await priya('POST', '/api/admin/metrics', {
        name: `Queue ${randomUUID().slice(0, 8)}`, unit: 'count', grain: 'instant', rollup: 'last', connectionId: connection.id,
        config: genericConfig(url), cadenceSeconds: 60, ownerIds: [p.eng], rules,
      })
    ).metric as { id: string; name: string };
  await metric('https://stuck.test/value');
  const queue = await metric('https://live.test/value', [{ kind: 'threshold', op: '>', threshold: 500, forMinutes: 0 }]);
  const owner = slackUser(app, p.team, await emailOf(p, p.eng));
  // No digest may be mistaken for the alert.
  await t.db.asOrg(p.org, (tx) =>
    tx.query(`UPDATE persons SET time_zone = 'UTC', digest_time = ((now() + interval '3 hours') AT TIME ZONE 'UTC')::time`));

  // From here the clock moves only when the test moves it.
  const start = Date.now() + 1000;
  vi.useFakeTimers({ toFake: ['Date'], now: start });
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => (release = resolve));
  let firstRead: number | undefined;
  let crossed: number | undefined;
  tool.answer = async (url) => {
    if (url.startsWith('https://stuck.test')) await stuck;
    // The value crosses right after a read: the longest anyone can wait for the next.
    firstRead ??= Date.now();
    if (Date.now() > firstRead) crossed ??= firstRead + 1;
    return { body: { value: crossed === undefined ? 100 : 900 } };
  };
  const read = () =>
    vi.waitFor(async () => {
      const [row] = await t.db.asOrg(p.org, (tx) =>
        tx.query('SELECT 1 FROM metric_sources WHERE metric_id = $1 AND lease_until IS NULL AND next_run_at > $2', [queue.id, new Date(Date.now())]));
      expect(row).toBeDefined();
    }, { timeout: 10_000, interval: 10 });

  const alerts = () => slack.sent().filter((c) => c.args.channel === owner.dmChannel);
  const worker = createWorker(deps);
  try {
    let arrived: number | undefined;
    for (let ms = 0; ms <= 5 * 60_000 && arrived === undefined; ms += 15_000) {
      vi.setSystemTime(start + ms);
      await worker.tick(new Date(start + ms));
      if (alerts().length) arrived = start + ms;
      else await read(); // a real tool answers well within the 15 seconds
    }
    expect(arrived, 'an alert arrived').toBeDefined();
    expect(crossed).toBeDefined();
    expect(arrived! - crossed!).toBeLessThanOrEqual(120_000);
    expect(text(alerts())).toContain(`${queue.name} is 900, above 500.`);
  } finally {
    release();
    vi.useRealTimers();
    await worker.stop();
  }
});
