// The server behind the browser tests: the real app and routes on a throwaway database, with fakes for everything
// outside Pulse, and the built web app. Playwright starts it (playwright.config.ts). All composition is in `deps`:
// replace it once src/server has a composition that takes its outside services.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import * as webApi from '@slack/web-api';
import { Hono } from 'hono';
import { createSession } from '../../src/access/session.ts';
import { createAsk } from '../../src/ask/answer.ts';
import { renderPng } from '../../src/ask/chart.ts';
import type { Llm } from '../../src/ask/llm.ts';
import { connectors, createFetchSource } from '../../src/connectors/registry.ts';
import type { ConnectorCtx, SafeFetch } from '../../src/contracts/connector.ts';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { createApp } from '../../src/server/app.ts';
import { CLIENT_ID, fakeGoogle, fakeMailer } from '../access/helpers.ts';
import { fakeLlm, result } from '../ask/fake.ts';
import { createTestDb } from '../helpers/db.ts';
import { mockWebApi, slack } from '../slack/fake.ts';

// Built apart from dist/, so that two runs, or a run and `npm run build`, never share files.
const dist = mkdtempSync(join(tmpdir(), 'pulse-web-'));
execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'], {
  env: { ...process.env, NODE_ENV: 'production' },
  stdio: 'inherit',
});
const t = await createTestDb();

/** Reads the question, not the whole conversation: "poem" is no metric, "active" could be two. */
const llm: Llm = {
  async call(request) {
    const { question, metrics } = JSON.parse(request.messages[0]!.content) as { question: string; metrics: { id: string; name: string }[] };
    const active = /how about active/i.test(question);
    const named = metrics.filter((m) => (active ? /activ/i.test(m.name) : question.toLowerCase().includes(m.name.toLowerCase())));
    const metricIds = named.map((m) => m.id);
    return fakeLlm({
      interpret: /poem/.test(question)
        ? { kind: 'unrelated' }
        : { kind: active ? 'clarify' : 'query', metricIds, period: 'last-week', comparison: 'previous', chart: 'line' },
      answer: (call, n) => {
        if (n === 0) return [{ name: 'make_chart', input: { kind: 'line', metricIds, period: 'last-week' } }];
        if (n === 1) return [{ name: 'compare', input: { metricId: metricIds[0], period: 'last-week', comparison: 'previous' } }];
        const r = result(call);
        return `{{${r.metric.nameRef}}} in the {{${r.period.ref}}}: {{${r.value?.ref}}}.`;
      },
    }).llm.call(request);
  },
};

// Slack's own client, answered by the fake of tests/slack.
webApi.WebClient.prototype.apiCall = mockWebApi(webApi).WebClient.prototype.apiCall;

/**
 * Google Analytics, enough for a test, a zone and a preview: 41, 38 and 52 on the last three finished days, for the
 * events below. Property 999 refuses; any other counts its days in Kolkata.
 */
const EVENTS = ['sign_up', 'newsletter_signup', 'page_view'];
const analytics: SafeFetch = async (url, init) => {
  const answer = (body: object | string, status = 200) =>
    ({ status, headers: new Headers(), text: typeof body === 'string' ? body : JSON.stringify(body), ms: 1 });
  if (url === 'https://oauth2.googleapis.com/token')
    return answer(readFileSync(new URL('../connectors/fixtures/ga4-token.json', import.meta.url), 'utf8'));
  const property = /^https:\/\/analyticsdata\.googleapis\.com\/v1beta\/properties\/(\d+):runReport$/.exec(url)?.[1];
  if (!property || property === '999') return answer({ error: { code: 403 } }, 403);
  const q = JSON.parse(init!.body!) as { dimensions: { name: string }[]; offset: number; dimensionFilter?: { filter: { inListFilter: { values: string[] } } } };
  const timeZone = 'Asia/Kolkata';
  const asked = q.dimensionFilter?.filter.inListFilter.values.filter((e) => EVENTS.includes(e)) ?? [''];
  const by = q.dimensions.map((d) => d.name);
  const date = (ago: number) => new Date(Date.now() - ago * 86_400_000).toLocaleDateString('en-CA', { timeZone }).replaceAll('-', '');
  const days = by.includes('date') ? [[3, 41], [2, 38], [1, 52]] : [[1, 52]];
  const rows = q.offset ? [] : days.flatMap(([ago, value]) => asked.map((event) => ({
    dimensionValues: by.map((name) => ({ value: name === 'date' ? date(ago!) : event })),
    metricValues: [{ value: String(value) }],
  })));
  return answer({ rows, rowCount: rows.length, metadata: { timeZone } });
};
const real = connectors.get('ga4')!;
const online = (ctx: ConnectorCtx) => ({ ...ctx, fetch: analytics });
connectors.set('ga4', {
  ...real,
  test: (ctx, creds) => real.test(online(ctx), creds),
  timeZone: (ctx, creds) => real.timeZone!(online(ctx), creds),
  fetch: (ctx, creds, config, window) => real.fetch(online(ctx), creds, config, window),
});

const mail = fakeMailer();
const google = fakeGoogle(); // also refuses every other outbound fetch
let app: Hono;
const outside = new Hono();

// Listening first: the address is part of the settings. Port 0 lets any number of runs share the machine.
const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request, env) => handle(request, env) });
await new Promise((done) => (server.listening ? done(null) : server.once('listening', done)));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: t.appUrl,
  PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY,
  PULSE_BASE_URL: base,
  PULSE_DEV_LOGIN: '1', // GET /auth/dev?email= signs a test in without a password hash
  PULSE_PROXY_HOPS: '1', // each test sends its own address, so that tests never share a rate limit
  PULSE_ALLOW_PRIVATE_HOSTS: '127.0.0.1', // the fake tool below
  PULSE_GOOGLE_CLIENT_ID: CLIENT_ID,
  PULSE_GOOGLE_CLIENT_SECRET: 'test-client-secret',
  PULSE_SLACK_CLIENT_ID: '111.222',
  PULSE_SLACK_CLIENT_SECRET: 'test-client-secret',
  PULSE_SLACK_SIGNING_SECRET: 'test-signing-secret',
  PULSE_AI_PROVIDER: 'azure',
  PULSE_AI_ENDPOINT: 'https://ai.invalid',
  PULSE_AI_KEY: 'test-key-not-real',
  PULSE_AI_MODEL: 'test-deployment',
  PULSE_AI_INPUT_USD_PER_MTOK: '2',
  PULSE_AI_OUTPUT_USD_PER_MTOK: '10',
});
// Every test makes its own addresses, so the list of who may create an organization is a pattern here.
env.signupAllowlist.includes = (email) => email.startsWith('founder-');

const deps: AppDeps = {
  db: t.db,
  env,
  mailer: mail.mailer,
  session: createSession({ db: t.db, env }),
  fetchSource: (...args) => createFetchSource(deps)(...args),
  messenger: { sendDm: async () => ({ channel: 'D1', ts: '1.1' }) },
  ask: (input) => createAsk(deps, llm)(input),
  renderPng,
};
app = createApp(deps);

outside.get('/__test/mail', (c) => c.json(mail.sent.filter((m) => m.to === c.req.query('to')).map((m) => m.text)));
// A customer's tool, for the generic connector, behind a key: 9 late yesterday and 5 today. With `note` it also sends that
// text back, and the key, as a careless tool would.
outside.get('/__test/tool', (c) => {
  const sent = c.req.header('authorization');
  if (sent !== 'Bearer tool-key') return c.json({ error: 'no' }, 403);
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
  const note = c.req.query('note');
  return c.json({ data: [{ late: 9, day: day(1) }, { late: 5, day: day(0) }], ...(note && { note, sent }) });
});
// Slack's consent page: the admin picks a workspace there, or declines.
outside.get('/__test/slack', (c) => {
  const to = new URL(c.req.query('to')!);
  const [state, team] = [to.searchParams.get('state')!, c.req.query('team')];
  const back = (query: Record<string, string>) => c.redirect(`/slack/oauth?${new URLSearchParams({ state, ...query })}`);
  if (c.req.query('declined')) return back({ error: 'access_denied' });
  if (team) {
    slack.teams.set(team, { token: `xoxb-test-${team}`, users: new Map(), name: 'Larkfield' });
    slack.codes.set(`code-${team}`, team);
    return back({ code: `code-${team}` });
  }
  return c.html(`<h1>Slack</h1><form><label>Workspace <input name="team"></label>
    <input type="hidden" name="to" value="${to.href.replaceAll('&', '&amp;')}"><button>Allow</button>
    <button name="declined" value="1">Cancel</button></form>`);
});
// Google's consent page. The browser is sent here instead of to accounts.google.com.
outside.get('/__test/google', (c) => {
  const email = c.req.query('as');
  if (email) return c.redirect(google.consent(new URL(c.req.query('to')!), { email, ...(c.req.query('hd') && { hd: 'a.test' }) }));
  return c.html(`<h1>Google</h1><form><label>Google email <input name="as"></label>
    <label><input type="checkbox" name="hd"> Company account</label>
    <input type="hidden" name="to" value="${c.req.query('to')!.replaceAll('&', '&amp;')}"><button>Allow</button></form>`);
});
outside.use('*', serveStatic({ root: dist }));
outside.get('*', serveStatic({ root: dist, path: 'index.html' }));

async function handle(request: Request, bindings: object): Promise<Response> {
  if (!/^\/(api|auth|slack|healthz)(\/|$)/.test(new URL(request.url).pathname)) return outside.fetch(request, bindings);
  const response = await app.fetch(request, bindings);
  const to = response.headers.get('location') ?? '';
  const page = to.startsWith('https://accounts.google.com/') ? 'google' : to.startsWith('https://slack.com/') ? 'slack' : null;
  return page
    ? new Response(null, { status: 302, headers: [...response.headers].map(([k, v]) => [k, k === 'location' ? `/__test/${page}?to=${encodeURIComponent(to)}` : v]) })
    : response;
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close();
    rmSync(dist, { recursive: true, force: true });
    void t.drop().finally(() => process.exit(0));
  });
}
// playwright.config.ts waits for this line and hands both values to the tests.
console.log(`ready pulse_e2e_url=${base} pulse_e2e_db=${t.appUrl} `);
