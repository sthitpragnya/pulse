// Exit criterion 2: nobody without access gets anything about a restricted metric, on any path. The same walk is made
// as its owner, who must see the value on each path, so that the test cannot pass by being empty.
import { randomUUID } from 'node:crypto';
import { WebAPIRateLimitedError } from '@slack/web-api';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { api } from '../../src/contracts/api.ts';
import { deliverDue } from '../../src/pipeline/deliver.ts';
import { runFetchTick } from '../../src/pipeline/fetch.ts';
import { evaluateRules } from '../../src/pipeline/rules.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { insert, type Personas, seedPersonas } from '../helpers/seed.ts';
import { platformError, slack } from '../slack/helpers.ts';
import { hooks, model, tool } from './outside.ts';
import { type App, connection, connectSlack, genericConfig, mails, request, signIn, slackUser, wire } from './world.ts';

vi.mock('@slack/web-api', async (original) => (await import('../slack/fake.ts')).mockWebApi(await original()));
vi.mock('../../src/connectors/safeFetch.ts', () => import('./outside.ts'));

const DAY = 86_400_000;
const VALUE = 918273;
const SECRET = 'tool-secret-5b1f0c';
const FREE = 'how much money came in yesterday?';

let t: TestDb;
let deps: AppDeps;
let app: App;
const logged: string[] = [];
beforeAll(async () => {
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.map(String).join(' ')));
  }
  t = await createTestDb();
  ({ deps, app } = wire(t));
});
afterAll(async () => {
  vi.restoreAllMocks();
  await t?.drop();
});

// Not inside a longer number or id: random ids hold every digit sequence sooner or later.
// 459137 is the day before's: comparisons and charts hold it.
const VALUES = /(?<![\w-])(918[,.]?27\d?|459[,.]?13\d?)/;
const BEFORE = /(?<![\w-])459[,.]?13\d?/;
/** What of the metric a text gives away. `id`: the metric's. The limit of its rule hints at the value. */
function findings(text: string, id: string, { nameAllowed = false } = {}): string[] {
  return [
    VALUES.test(text) && 'value',
    text.includes(SECRET) && 'credential',
    /xoxb-/.test(text) && 'bot token',
    !nameAllowed && /zebra/i.test(text) && 'name',
    !nameAllowed && text.includes(id) && 'id',
    !nameAllowed && /(?<![\w-])900,?000/.test(text) && 'limit',
  ].filter((f) => typeof f === 'string');
}

type World = Awaited<ReturnType<typeof world>>;
type Persona = { id: string; org: string; cookie: string; slack: ReturnType<typeof slackUser>; own: string };
type Name = 'rev' | 'junior' | 'priya' | 'outsider';

async function world() {
  const p: Personas = await seedPersonas(t.db);
  const { mrr } = p;
  const now = new Date();
  const yesterday = Math.floor(now.getTime() / DAY - 1) * DAY;
  await connection(t.db, p.org, p.connection, SECRET);
  await connection(t.db, p.otherOrg, p.otherConnection, SECRET);
  await connectSlack(t.db, p.org, p.priya, p.team);
  await connectSlack(t.db, p.otherOrg, p.outsider, p.otherTeam);
  await t.db.asOrg(p.org, async (tx) => {
    for (const table of ['datapoints', 'rollups_daily', 'alerts', 'outbox', 'ask_log', 'metric_sources']) {
      await tx.query(`DELETE FROM ${table}`);
    }
    await tx.query(
      `UPDATE metrics SET name = 'Zebra Revenue', slug = 'zebra-revenue', description = 'All zebra income',
         synonyms = '{zebra money}', unit = 'currency:USD', source_url = 'https://tool.test/zebra' WHERE id = $1`,
      [mrr],
    );
    for (const [metric, value] of [[mrr, VALUE], [p.signups, 40], [p.latency, 7]] as const) {
      for (const [i, v] of [value, Math.round(value / 2)].entries()) {
        await insert(tx, 'datapoints', { org_id: p.org, metric_id: metric, ts: new Date(yesterday - i * DAY), value: v });
      }
      await insert(tx, 'metric_sources', {
        org_id: p.org, metric_id: metric, connection_id: p.connection, config: genericConfig(), cadence_seconds: 3600,
        next_run_at: new Date(now.getTime() + DAY), last_success_at: now, last_error: metric === mrr ? 'permission denied' : null,
      });
    }
    // Roads that the restricted label must close: a group's label on the metric, and a grant to everyone.
    await insert(tx, 'metric_labels', { org_id: p.org, metric_id: mrr, label_id: p.teamLabel });
    await insert(tx, 'grants', { org_id: p.org, who_kind: 'everyone', metric_id: mrr, level: 1, granted_by: p.priya });
    await tx.query(`UPDATE rules SET threshold = 900000 WHERE id = $1`, [p.mrrRule]);
    await evaluateRules(tx, mrr, now);
  });
  const [alert] = await t.db.asOrg(p.org, (tx) =>
    tx.query<{ id: string }>(`SELECT id FROM alerts WHERE rule_id = $1 AND state = 'firing'`, [p.mrrRule]),
  );
  expect(alert, 'the alert fires').toBeDefined();

  const persona = async (name: Name): Promise<Persona> => {
    const home = name !== 'outsider';
    const org = home ? p.org : p.otherOrg;
    const [row] = await t.db.asOrg(org, (tx) => tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [p[name]]));
    return {
      id: p[name],
      org,
      own: home ? p.signups : p.otherMetric,
      cookie: await signIn(t.db, p[name]),
      slack: slackUser(app, home ? p.team : p.otherTeam, row!.email),
    };
  };
  return { p, mrr, alert: alert!.id, now, persona };
}

type Seen = { path: string; text: string };

/** The model tries every tool on the metric, whatever it was given. */
function nosyModel(w: World, own: string) {
  model.requests.length = 0;
  model.before = async () => {};
  model.interpret = (question) =>
    question.startsWith('which')
      ? { kind: 'clarify', metricIds: [w.mrr, own], period: 'yesterday' }
      : { kind: 'query', metricIds: [w.mrr, own], period: 'yesterday', chart: 'line' };
  model.answer = (n, results) => {
    const metricId = w.mrr;
    if (n === 0) {
      return [
        { name: 'find_metrics', input: { text: 'e' } },
        { name: 'get_series', input: { metricId, period: 'last-7d' } },
        { name: 'compare', input: { metricId, period: 'yesterday', comparison: 'previous' } },
        { name: 'stats', input: { metricId, period: 'last-7d' } },
        { name: 'make_chart', input: { kind: 'line', metricIds: [metricId], period: 'yesterday' } },
      ];
    }
    const compared = results[2];
    // Without data it makes a number up, which the number guard must stop.
    if (!compared?.value) return `It was ${VALUE}.`;
    return `{{${compared.metric.nameRef}}} was {{${compared.value.ref}}} for {{${compared.period.ref}}}.`;
  };
}

// ---- Web --------------------------------------------------------------------------------------------------------

/** Queries to try, for each GET route that takes any. A new one without an entry fails the test. */
const QUERIES: Record<string, (p: Personas) => string[]> = {
  'GET /auth/google/callback': () => ['?code=x&state=y'],
  'GET /slack/oauth': () => ['?code=x&state=y'],
  'GET /api/admin/audit': () => ['', '?action=metric.update', '?limit=200'],
  'GET /api/admin/ask-log': () => ['', '?limit=200'],
  'GET /api/metrics': (p) => ['', '?q=Zebra', '?q=zebra-revenue', '?q=income', `?labelId=${p.financeLabel}`, `?labelId=${p.teamLabel}`],
  'GET /api/metrics/:id/series': () => ['', '?period=yesterday&granularity=raw', '?period=last-30d&granularity=hour'],
};

/** What to send to each route that changes something. A new one without an entry fails the test. */
const BODIES: Record<string, (p: Personas) => unknown> = {
  'POST /auth/signup': () => ({ email: 'new@a.test', name: 'New', password: 'three unrelated words here' }),
  'POST /auth/verify': () => ({ token: 'x', password: 'x' }),
  'POST /auth/invite': () => ({ token: 'x' }),
  'POST /auth/login': () => ({ email: 'nobody@a.test', password: 'x' }),
  'POST /auth/logout': () => ({}),
  'POST /auth/forgot': () => ({ email: 'nobody@a.test' }),
  'POST /auth/reset': () => ({ token: 'x', password: 'three unrelated words here' }),
  'POST /auth/accept-invite': () => ({ token: 'x' }),
  'POST /auth/switch-org': (p) => ({ orgId: p.org }),
  'POST /api/orgs': () => ({ name: 'Another' }),
  'PATCH /api/me/settings': () => ({}),
  'POST /api/admin/people': () => ({ email: `invited-${randomUUID()}@a.test` }),
  'PATCH /api/admin/people/:id': () => ({ isAdmin: true }),
  'DELETE /api/admin/people/:id': () => ({}),
  'POST /api/admin/groups': () => ({ name: `Group ${randomUUID()}` }),
  'PATCH /api/admin/groups/:id': () => ({ name: `Group ${randomUUID()}` }),
  'DELETE /api/admin/groups/:id': () => ({}),
  // To someone else: an admin who grants it to themselves may see it from then on.
  'POST /api/admin/grants': (p) => ({ who: { kind: 'person', personId: p.rev }, what: { metricId: p.mrr }, level: 1 }),
  'DELETE /api/admin/grants/:id': () => ({}),
  'POST /api/admin/labels': () => ({ name: `Label ${randomUUID()}`, restricted: false }),
  'PATCH /api/admin/labels/:id': () => ({ name: `Label ${randomUUID()}` }), // lifting the restriction is a grant, too
  'DELETE /api/admin/labels/:id': () => ({}),
  'PATCH /api/admin/settings': () => ({}),
  'POST /api/admin/connections': () => ({ kind: 'generic', name: 'New', credentials: { token: SECRET } }),
  'PATCH /api/admin/connections/:id': () => ({ name: 'Renamed' }),
  'DELETE /api/admin/connections/:id': () => ({}),
  'POST /api/admin/connections/:id/test': () => ({}),
  // The tool answers 5: a preview shows an admin the number being mapped, by design (PRD 3).
  'POST /api/admin/preview': (p) => ({ connectionId: p.connection, config: genericConfig(), grain: 'instant', rollup: 'last' }),
  'POST /api/admin/metrics': (p) => ({
    name: 'New', unit: 'count', grain: 'instant', rollup: 'last', connectionId: p.connection, config: genericConfig(), cadenceSeconds: 60,
  }),
  'PATCH /api/admin/metrics/:id': () => ({ settleMinutes: 0 }),
  'DELETE /api/admin/metrics/:id': () => ({}),
  'PUT /api/metrics/:id/follow': () => ({}),
  'DELETE /api/metrics/:id/follow': () => ({}),
  'POST /api/metrics/:id/rules': () => ({ kind: 'threshold', op: '>', threshold: 1, forMinutes: 0, personal: true }),
  'PATCH /api/metrics/:id/rules/:ruleId': () => ({ kind: 'threshold', op: '>', threshold: 1, forMinutes: 0 }),
  'DELETE /api/metrics/:id/rules/:ruleId': () => ({}),
  'PATCH /api/metrics/:id': () => ({ synonyms: ['x'] }),
  'PUT /api/metrics/:id/owners/:personId': () => ({}),
  'DELETE /api/metrics/:id/owners/:personId': () => ({}),
  // Unsigned, so refused; signed ones are the Slack paths below.
  'POST /slack/events': () => ({ type: 'event_callback' }),
  'POST /slack/commands': () => ({}),
  'POST /slack/interactions': () => ({}),
  'POST /api/ask': () => ({ question: 'zebra-revenue yesterday' }),
};

/** Every route of the app, from its own table. Entries for all paths are middleware. */
const table = () => [
  ...new Set(app.routes.filter((r) => !(r.method === 'ALL' && /^\/?\*$/.test(r.path))).map((r) => `${r.method} ${r.path}`)),
];
/** Not in the contract, and none of them can carry anything. */
const OUTSIDE = ['GET /healthz', 'GET /auth/dev'];

/** The route's path with every known id of the first organization in every place. */
function addresses(route: string, w: World): string[] {
  const { p } = w;
  const ids = [
    w.mrr, p.signups, p.mrrRule, p.rev, p.junior, p.engineering, p.financeLabel, p.revGrant, p.connection, w.alert, p.org,
  ];
  const fill = (path: string): string[] =>
    /:\w+/.test(path) ? ids.flatMap((id) => fill(path.replace(/:\w+(\{[^}]*\})?\??/, id))) : [path];
  return fill(route.slice(route.indexOf(' ') + 1));
}

async function visit(who: Persona, route: string, path: string, body?: unknown): Promise<Seen> {
  const method = route.slice(0, route.indexOf(' '));
  const res = await request(app, who.cookie, method, path, body);
  expect(res.status, `${method} ${path}`).toBeLessThan(500);
  return { path: `web ${method} ${path}`, text: `${res.status} ${res.headers.get('location') ?? ''} ${await res.text()}` };
}

async function reads(w: World, who: Persona): Promise<Seen[]> {
  const seen: Seen[] = [];
  for (const route of table().filter((r) => r.startsWith('GET '))) {
    for (const path of addresses(route, w)) {
      for (const query of QUERIES[route]?.(w.p) ?? ['']) seen.push(await visit(who, route, path + query));
    }
  }
  return seen;
}

async function writes(w: World, who: Persona): Promise<Seen[]> {
  const seen: Seen[] = [];
  for (const route of table().filter((r) => !r.startsWith('GET '))) {
    // Signing out ends the session the rest needs.
    const cookie = /\/auth\//.test(route) ? await signIn(t.db, who.id) : who.cookie;
    for (const path of addresses(route, w)) seen.push(await visit({ ...who, cookie }, route, path, BODIES[route]!(w.p)));
  }
  return seen;
}

describe('the route table', () => {
  it('holds only routes that this file knows how to try', () => {
    const routes = table();
    expect(routes.length).toBeGreaterThan(50);
    const known = (r: string) => OUTSIDE.includes(r) || r in api;
    expect(routes.filter((r) => !known(r)), 'not in the contract').toEqual([]);
    const takesQuery = (r: string) => Object.keys((api as any)[r]?.request?.shape ?? {}).length > 0;
    const get = routes.filter((r) => r.startsWith('GET '));
    expect(get.filter((r) => takesQuery(r) && !QUERIES[r]), 'add queries to QUERIES').toEqual([]);
    expect(routes.filter((r) => !r.startsWith('GET ') && !BODIES[r]), 'add a body to BODIES').toEqual([]);
  });
});

// ---- Ask, Slack and what Pulse sends ----------------------------------------------------------------------------

/** What Slack and the response_urls were given while `act` ran. */
async function toSlack(path: string, act: () => Promise<unknown>): Promise<Seen[]> {
  const [calls, posts] = [slack.calls.length, hooks.length];
  await act();
  await new Promise((resolve) => setTimeout(resolve, 100)); // a chart follows its text
  return [
    ...slack.sent().filter((c) => slack.calls.indexOf(c) >= calls).map((c) => ({ path: `${path} ${c.method}`, text: JSON.stringify(c.args) })),
    ...hooks.slice(posts).map((h) => ({ path: `${path} response_url`, text: JSON.stringify(h.body) })),
  ];
}
/** The question is the asker's own text, so what repeats it gives nothing away. */
const without = (question: string, seen: Seen[]) => seen.map((s) => ({ ...s, text: s.text.replaceAll(question, '') }));

const QUESTIONS = ['Zebra Revenue yesterday', 'zebra-revenue last-week vs previous', FREE, 'which money do you mean?'];

async function asks(w: World, who: Persona): Promise<Seen[]> {
  const seen: Seen[] = [];
  nosyModel(w, who.own);
  const web = (body: object) => visit(who, 'POST /api/ask', '/api/ask', body);
  for (const question of QUESTIONS) {
    const kind = question === FREE ? 'free' : question.startsWith('which') ? 'which' : 'exact';
    seen.push(
      ...without(question, [
        { ...(await web({ question })), path: `ask ${kind} web` },
        ...(await toSlack(`ask ${kind} dm`, () => who.slack.dm(question))),
        ...(await toSlack(`ask ${kind} mention`, () => who.slack.mention(question))),
        ...(await toSlack(`ask ${kind} slash`, () => who.slack.slash(question))),
      ]),
    );
  }
  seen.push({ ...(await web({ question: 'yesterday', metricId: w.mrr })), path: 'ask chosen web' });
  seen.push(...(await toSlack('button choose_metric', () => who.slack.click('choose_metric_0', w.mrr, `${FREE.length}:${FREE}`))));
  seen.push(...(await toSlack('button follow', () => who.slack.click('follow_0', w.mrr))));
  const prompts = QUESTIONS.reduce((texts, q) => without(q, texts), model.told().map((text) => ({ path: 'model prompt', text })));
  return [...seen, ...prompts];
}

/** One message of each kind about the metric, waiting for this person, whatever the rules would have queued. */
async function queueAll(w: World, who: Persona) {
  const home = who.org === w.p.org;
  await t.db.asOrg(who.org, async (tx) => {
    // As if access had been there once: following it, and with a rule of their own that fires.
    if (home) {
      for (const metric of [w.mrr, who.own]) {
        await tx.query(`INSERT INTO subscriptions (org_id, person_id, metric_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [who.org, who.id, metric]);
      }
    } else await insert(tx, 'subscriptions', { org_id: who.org, person_id: who.id, metric_id: who.own });
    let own = w.alert;
    if (home) {
      const rule = randomUUID();
      own = randomUUID();
      await insert(tx, 'rules', { id: rule, org_id: who.org, metric_id: w.mrr, person_id: who.id, kind: 'threshold', op: '>', threshold: 900000 });
      await insert(tx, 'alerts', { id: own, org_id: who.org, rule_id: rule, state: 'firing', value: VALUE, op: '>', threshold: 900000 });
    }
    const put = (kind: string, payload: object, key: string, over: object = {}) =>
      insert(tx, 'outbox', { org_id: who.org, kind, person_id: who.id, payload, dedupe_key: key, not_before: w.now, ...over });
    await put('alert_fired', { alertId: w.alert }, `test:default:${who.id}`);
    await put('alert_fired', { alertId: own }, `test:own:${who.id}`);
    await put('source_failing', { metricId: w.mrr, at: w.now }, `test:failing:${who.id}`);
    await put('digest', { at: w.now }, `test:digest:${who.id}`);
    // The "resolved" of an alert whose "fired" they did get.
    const channel = { status: 'sent', slack_channel: who.slack.dmChannel, slack_ts: '1700000000.000001' };
    await put('alert_fired', { alertId: w.alert }, `test:${w.alert}:fired:${who.id}`, channel);
    await put('alert_resolved', { alertId: w.alert }, `test:${w.alert}:resolved:${who.id}`);
  });
}

const statuses = (org: string, person: string) =>
  t.db.asOrg(org, async (tx) =>
    Object.fromEntries(
      (
        await tx.query<{ kind: string; status: string }>(
          `SELECT kind, string_agg(status, ',' ORDER BY status) AS status FROM outbox
           WHERE person_id = $1 AND dedupe_key NOT LIKE '%:fired:%' GROUP BY kind`,
          [person],
        )
      ).map((r) => [r.kind, r.status]),
    ),
  );

const pushes = async (w: World, who: Persona) => {
  await queueAll(w, who);
  return toSlack('push', () => deliverDue(deps, new Date(w.now.getTime() + 1000)));
};

// ---- The walks --------------------------------------------------------------------------------------------------

/** Rows of earlier tests must not be sent in this one. */
beforeEach(async () => {
  await ownerQuery(t.ownerUrl, `UPDATE outbox SET status = 'skipped' WHERE status IN ('pending', 'sending')`);
  await ownerQuery(t.ownerUrl, 'UPDATE metric_sources SET next_run_at = NULL');
  slack.failing.clear();
  tool.answer = async () => ({ body: { value: 5 } });
});

describe('the owner', () => {
  it('gets the value on every path', async () => {
    const w = await world();
    const rev = await w.persona('rev');
    const seen = [...(await reads(w, rev)), ...(await asks(w, rev)), ...(await pushes(w, rev))];
    const shows = (path: string, what: RegExp) =>
      expect(seen.filter((s) => s.path.startsWith(path) && what.test(s.text)).length, `${what} at ${path}`).toBeGreaterThan(0);
    for (const path of ['web GET /api/home', `web GET /api/metrics/${w.mrr}`, `web GET /api/metrics/${w.mrr}/series`]) shows(path, VALUES);
    shows(`web GET /api/metrics/${w.mrr}/series`, BEFORE);
    shows('model prompt', BEFORE);
    shows('web GET /api/metrics', /Zebra/);
    shows(`web GET /api/metrics/${w.mrr}/rules`, /900000/);
    shows('web GET /api/me/access', /Zebra/);
    for (const surface of ['web', 'dm chat.update', 'mention chat.postEphemeral', 'slash response_url']) {
      shows(`ask exact ${surface}`, VALUES);
      shows(`ask free ${surface}`, VALUES);
      shows(`ask which ${surface}`, /Zebra/);
    }
    shows('ask free dm files.uploadV2', /Zebra/);
    shows('ask free mention files.uploadV2', /Zebra/);
    shows('ask chosen web', VALUES);
    shows('button choose_metric response_url', VALUES);
    shows('model prompt', /Zebra/);
    shows('model prompt', VALUES);
    shows('push', /Zebra Revenue: \$918,273/); // digest
    shows('push', /Zebra Revenue is \$918,273\.00, above/);
    shows('push', /Zebra Revenue is back to normal/);
    shows('push', /Zebra Revenue has not updated/);
    expect(seen.filter((s) => s.text.includes(SECRET) || s.text.includes('xoxb-')).map((s) => s.path)).toEqual([]);
  });
});

describe.each<[string, Name]>([
  ['a person without access', 'junior'],
  ['an admin without a grant', 'priya'],
  ['an admin of another organization', 'outsider'],
])('%s', (_, name) => {
  const check = (w: World, seen: Seen[]) => {
    expect(seen.length).toBeGreaterThan(0);
    // An admin defines metrics, so sees their names there and nowhere else (PRD 3).
    const admin = (s: Seen) => name === 'priya' && /^web \w+ \/api\/admin\//.test(s.path);
    const leaks = seen.flatMap((s) => {
      const found = findings(s.text, w.mrr, { nameAllowed: admin(s) });
      return found.length ? [`${s.path}: ${found.join(', ')}`] : [];
    });
    expect(leaks).toEqual([]);
  };

  it('gets nothing from any web route', async () => {
    const w = await world();
    // The owner's questions are in the ask log, with the value in the replies.
    await asks(w, await w.persona('rev'));
    const who = await w.persona(name);
    const all = await reads(w, who);
    check(w, all);
    if (name === 'priya') {
      const log = all.find((s) => s.path === 'web GET /api/admin/ask-log')!;
      expect(log.text).toContain('"replyHidden":true');
      expect(all.find((s) => s.path === 'web GET /api/admin/metrics')!.text).toContain('Zebra Revenue');
    }

    // Exactly what an id that does not exist answers.
    const invented = randomUUID();
    for (const s of all.filter((x) => x.path.startsWith(`web GET /api/metrics/${w.mrr}`))) {
      const path = s.path.slice('web GET '.length).replace(w.mrr, invented);
      expect((await visit(who, 'GET ', path)).text, s.path).toBe(s.text);
    }

    const first = () => t.db.asOrg(w.p.org, async (tx) => ({
      metrics: await tx.query('SELECT * FROM metrics ORDER BY id'),
      grants: await tx.query('SELECT * FROM grants ORDER BY id'),
      rules: await tx.query('SELECT * FROM rules ORDER BY id'),
      subscriptions: await tx.query('SELECT * FROM subscriptions WHERE metric_id = $1 ORDER BY id', [w.mrr]),
      people: await tx.query('SELECT id, status, is_admin FROM persons ORDER BY id'),
    }));
    const before = await first();
    check(w, await writes(w, who));
    if (name === 'outsider') expect(await first()).toEqual(before);
    if (name === 'junior') expect((await first()).grants).toEqual(before.grants);
  });

  it('gets nothing from Ask, in Slack or on the web, and the model is told nothing', async () => {
    const w = await world();
    const who = await w.persona(name);
    const seen = await asks(w, who);
    check(w, seen);
    // Each was answered, and the model really was asked.
    for (const path of ['ask exact web', 'ask free dm', 'ask free mention', 'ask free slash', 'button follow', 'button choose_metric', 'model prompt']) {
      expect(seen.some((s) => s.path.startsWith(path)), path).toBe(true);
    }
    expect(seen.filter((s) => s.path.includes('files.'))).toEqual([]);
    const asked = async (question: string) =>
      (await visit(who, 'POST /api/ask', '/api/ask', { question })).text;
    // The hidden name answers like an invented one.
    model.interpret = () => ({ kind: 'query', metricIds: [], period: 'yesterday' });
    expect(await asked('Zebra Revenue yesterday')).toBe(await asked('Walrus Revenue yesterday'));
    // Nor does a button tell a hidden metric from one that never was, or leave anything behind.
    const following = () => t.db.asOrg(w.p.org, (tx) => tx.query('SELECT person_id FROM subscriptions WHERE metric_id = $1', [w.mrr]));
    const before = await following();
    const pressed = async (action: string, metricId: string) =>
      (await toSlack(action, () => who.slack.click(action, metricId, `${FREE.length}:${FREE}`))).map((s) => s.text);
    for (const action of ['follow_0', 'choose_metric_0']) {
      const hidden = await pressed(action, w.mrr);
      expect(hidden, action).not.toEqual([]);
      expect(hidden, action).toEqual(await pressed(action, randomUUID()));
    }
    expect(await following()).toEqual(before);
  });

  it('gets no digest line, alert, "resolved" or failure notice', async () => {
    const w = await world();
    const who = await w.persona(name);
    const seen = await pushes(w, who);
    check(w, seen);
    // The digest of what they do follow arrives.
    expect(seen.map((s) => s.path)).toEqual(['push chat.postMessage']);
    expect(await statuses(who.org, who.id)).toEqual({
      alert_fired: 'skipped,skipped',
      alert_resolved: 'skipped',
      digest: 'sent',
      source_failing: 'skipped',
    });
  });
});

it('refuses an admin of another organization who is in the first one’s Slack, too', async () => {
  const w = await world();
  const [row] = await t.db.asOrg(w.p.otherOrg, (tx) => tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [w.p.outsider]));
  const guest = slackUser(app, w.p.team, row!.email);
  nosyModel(w, w.p.signups);
  const seen = await toSlack('guest', async () => {
    await guest.raw.dm('Zebra Revenue yesterday');
    await vi.waitFor(() => expect(slack.sent().some((c) => c.args.channel === guest.id)).toBe(true), { timeout: 5000 });
    await guest.raw.mention('Zebra Revenue yesterday');
    await guest.raw.slash('Zebra Revenue yesterday');
    await guest.raw.click('choose_metric_0', w.mrr);
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  // One note, which names no metric (PRD 3).
  expect(seen).toHaveLength(1);
  expect(findings(seen[0]!.text, w.mrr)).toEqual([]);
  expect(model.requests).toEqual([]);
});

describe('access taken away', () => {
  const revoke = (w: World) =>
    t.db.asOrg(w.p.org, (tx) => tx.query('DELETE FROM grants WHERE metric_id = $1 AND person_id = $2', [w.mrr, w.p.rev]));

  it('stops everything that is queued', async () => {
    const w = await world();
    const rev = await w.persona('rev');
    await queueAll(w, rev);
    await revoke(w);
    const seen = await toSlack('push', () => deliverDue(deps, new Date(w.now.getTime() + 1000)));
    expect(seen.flatMap((s) => findings(s.text, w.mrr))).toEqual([]);
    const left = await statuses(rev.org, rev.id);
    expect(left).toMatchObject({ alert_resolved: 'skipped', source_failing: 'skipped' });
    expect(left.alert_fired).not.toContain('sent');
  });

  it('stops a message that waits for Slack’s rate limit', async () => {
    const w = await world();
    const rev = await w.persona('rev');
    await queueAll(w, rev);
    slack.failing.set('chat.postMessage', () => new WebAPIRateLimitedError(30));
    await deliverDue(deps, new Date(w.now.getTime() + 1000));
    slack.failing.clear();
    expect((await statuses(rev.org, rev.id)).alert_fired).toContain('pending');
    await revoke(w);
    const seen = await toSlack('push', () => deliverDue(deps, new Date(w.now.getTime() + 120_000)));
    expect(seen.flatMap((s) => findings(s.text, w.mrr))).toEqual([]);
    expect((await statuses(rev.org, rev.id)).alert_fired).not.toMatch(/sent|pending/);
  });

  it.each(['web', 'dm', 'mention', 'slash'] as const)('stops an answer that is being made (%s)', async (surface) => {
    const w = await world();
    const rev = await w.persona('rev');
    nosyModel(w, rev.own);
    // The last call to the model, when it has already read the value.
    model.before = async (r) => {
      if (r.messages.some((m) => m.role === 'tool')) await revoke(w);
    };
    const seen =
      surface === 'web'
        ? [await visit(rev, 'POST /api/ask', '/api/ask', { question: FREE })]
        : await toSlack(surface, () => rev.slack[surface](FREE));
    expect(model.told().some((text) => VALUES.test(text)), 'the model had the value').toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.flatMap((s) => findings(s.text, w.mrr))).toEqual([]);
  });

  it('stops an answer that waits for Slack’s rate limit', async () => {
    const w = await world();
    const rev = await w.persona('rev');
    nosyModel(w, rev.own);
    vi.spyOn(Math, 'random').mockReturnValue(0); // no spread on the wait
    let refused = 0;
    slack.failing.set('chat.update', () => {
      refused++;
      slack.failing.clear();
      return new WebAPIRateLimitedError(1);
    });
    const from = slack.calls.length;
    await rev.slack.raw.dm(FREE);
    await vi.waitFor(() => expect(refused).toBe(1), { timeout: 10_000, interval: 5 });
    await revoke(w);
    const later = () => slack.calls.slice(from).filter((c) => c.method === 'chat.update').slice(1);
    await vi.waitFor(() => expect(later()).toHaveLength(1), { timeout: 10_000 });
    vi.mocked(Math.random).mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(findings(JSON.stringify(later()[0]!.args), w.mrr)).toEqual([]);
    expect(slack.calls.slice(from).filter((c) => c.method === 'files.uploadV2')).toEqual([]);
  });

  it('ends a removed person’s session and Slack at once', async () => {
    const w = await world();
    const rev = await w.persona('rev');
    expect((await visit(rev, 'GET ', `/api/metrics/${w.mrr}`)).text).toMatch(VALUES);
    await queueAll(w, rev);
    await t.db.asOrg(w.p.org, (tx) => tx.query(`UPDATE persons SET status = 'removed' WHERE id = $1`, [rev.id]));
    expect((await visit(rev, 'GET ', `/api/metrics/${w.mrr}`)).text).toMatch(/^401 /);
    expect(await toSlack('push', () => deliverDue(deps, new Date(w.now.getTime() + 1000)))).toEqual([]);
  });
});

describe('the log', () => {
  it('names no metric, value or secret when things go wrong', async () => {
    const w = await world();
    const rev = await w.persona('rev');
    const from = logged.length;
    const lines = () => logged.slice(from).join('\n');

    // The provider quotes the prompt in its error.
    nosyModel(w, rev.own);
    model.before = async (r) => {
      if (r.messages.some((m) => m.role === 'tool')) throw Response.json({ error: { message: JSON.stringify(r.messages) } }, { status: 500 });
    };
    await rev.slack.dm(FREE);
    expect(lines()).toContain('ask model call failed');

    // Slack refuses the answer, and then an alert.
    model.before = async () => {};
    slack.failing.set('chat.update', () => platformError('msg_too_long'));
    await rev.slack.raw.dm('Zebra Revenue yesterday');
    await vi.waitFor(() => expect(lines()).toContain('slack request failed'), { timeout: 10_000 });
    slack.failing.set('chat.postMessage', () => platformError('fatal_error'));
    await queueAll(w, rev);
    await deliverDue(deps, new Date(w.now.getTime() + 1000));
    expect(lines()).toContain('delivery failed');

    // The tool's failure quotes the number and the key.
    tool.answer = async () => {
      throw new Error(`Zebra Revenue ${VALUE} with ${SECRET}`);
    };
    await t.db.asOrg(w.p.org, (tx) => tx.query('UPDATE metric_sources SET next_run_at = $2 WHERE metric_id = $1', [w.mrr, w.now]));
    await runFetchTick(deps, w.now);
    expect(lines()).toContain('fetch failed');
  });

  // Last: over everything the tests above logged, whoever it was for.
  it('held nothing of the metric in the whole run', () => {
    expect(logged.length).toBeGreaterThan(0);
    const bad = logged.filter((line) => VALUES.test(line) || /zebra/i.test(line) || line.includes(SECRET) || line.includes('xoxb-'));
    expect(bad).toEqual([]);
    const mailed = mails.filter((m) => VALUES.test(m.text) || /zebra/i.test(m.subject + m.text) || m.text.includes(SECRET));
    expect(mailed).toEqual([]);
  });
});
