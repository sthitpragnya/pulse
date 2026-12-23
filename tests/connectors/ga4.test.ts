// Google is never called: ctx.fetch is a fake that answers like the token endpoint, the Data API and the Admin API.
// Keys are generated here, at run time.
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectors, createFetchSource } from '../../src/connectors/registry.ts';
import { api } from '../../src/contracts/api.ts';
import { templateConfig, type Ga4Config, type Ga4Credentials } from '../../src/contracts/configs.ts';
import { SourceError, type ConnectorCtx, type Point, type SafeFetch } from '../../src/contracts/connector.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { testApp } from '../helpers/app.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { seedPersonas } from '../helpers/seed.ts';
import { fakeNet } from './harness.ts';

// The routes build their own fetch; this hands them the fake too.
const routed = vi.hoisted(() => ({ fetch: null as null | ((url: string, init?: any) => Promise<any>) }));
vi.mock('../../src/connectors/safeFetch.ts', () => ({
  createSafeFetch: () => (url: string, init?: any) => routed.fetch!(url, init),
}));

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const MARKER = 'reply-marker-7c1f';
const NOW = '2026-12-02T18:00:00Z'; // 10:00 on 2 December in Los Angeles

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/ga4-${name}.json`, import.meta.url), 'utf8'));
const errors = fixture('errors');

const pair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const keys = [pair(), pair()];

/** What must never show up in a reason, error, log, response or stored field. */
const secrets = new Set<string>([MARKER]);
for (const key of keys)
  for (const line of key.privateKey.split('\n')) if (line.length > 20 && !line.startsWith('-')) secrets.add(line.slice(0, 32));

const leaks = (text: string) => [...secrets].filter((s) => text.includes(s));

/** A new service account for every call, so that no test is served another's cached token. */
function account(over: Record<string, unknown> = {}, key = keys[0]!, email?: string) {
  const id = randomBytes(6).toString('hex');
  const client_email = email ?? `reader-${id}@invented-project.iam.gserviceaccount.com`;
  secrets.add(client_email);
  const json = {
    type: 'service_account',
    project_id: 'invented-project',
    private_key_id: id,
    private_key: key.privateKey,
    client_email,
    token_uri: TOKEN_URL,
    ...over,
  };
  return { key, email: client_email, creds: { serviceAccountJson: JSON.stringify(json), propertyId: '100200300' } };
}

type Days = Record<string, { activeUsers?: number; events?: Record<string, number> }>;
type Request = { url: string; method: string; headers: Record<string, string>; body: string };
type Reply = { status: number; body: unknown };

function fakeGoogle(accounts: ReturnType<typeof account>[] = []) {
  const google = {
    accounts,
    now: new Date(NOW),
    zone: 'America/Los_Angeles',
    data: {} as Days,
    requests: [] as Request[],
    tokenRequests: [] as { header: any; claims: any; verified: boolean }[],
    issued: new Map<string, { email: string; until: number }>(),
    expiresIn: 3599,
    pageCap: Infinity,
    /** Replaces the answer of every report and property request. */
    answer: null as null | Reply,
    tokenAnswer: null as null | Reply,
    /** Metadata Google adds to a report that reads single events. */
    flags: {} as object,
    fetch: null as unknown as SafeFetch,
  };

  function token(req: Request): Reply {
    const form = new URLSearchParams(req.body);
    const [head, claim, signature] = (form.get('assertion') ?? '').split('.');
    const decode = (part = '') => JSON.parse(Buffer.from(part, 'base64url').toString() || 'null');
    const [header, claims] = [decode(head), decode(claim)];
    const verified = google.accounts.some(
      (a) =>
        a.email === claims?.iss &&
        verify('RSA-SHA256', Buffer.from(`${head}.${claim}`), a.key.publicKey, Buffer.from(signature ?? '', 'base64url')),
    );
    google.tokenRequests.push({ header, claims, verified });
    if (google.tokenAnswer) return google.tokenAnswer;
    if (!verified || form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer')
      return { status: 400, body: errors.invalid_grant };
    const value = `ya29.invented-${randomBytes(8).toString('hex')}`;
    secrets.add(value);
    google.issued.set(value, { email: claims.iss, until: google.now.getTime() + google.expiresIn * 1000 });
    return { status: 200, body: { ...fixture('token'), access_token: value, expires_in: google.expiresIn } };
  }

  /** Enough of runReport to answer any sensible way of asking for daily values. */
  function report(req: Request): Reply {
    const bad: Reply = { status: 400, body: errors[400] };
    const q = JSON.parse(req.body);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: google.zone }).format(google.now);
    const shift = (day: string, by: number) => new Date(Date.parse(day) + by * 86_400_000).toISOString().slice(0, 10);
    const date = (s: string) => {
      const ago = /^(\d+)daysAgo$/.exec(s);
      if (ago) return shift(today, -Number(ago[1]));
      return s === 'today' ? today : s === 'yesterday' ? shift(today, -1) : s;
    };
    const matches = (e: any, name: string): boolean => {
      if (!e) return true;
      if (e.orGroup) return e.orGroup.expressions.some((x: any) => matches(x, name));
      if (e.andGroup) return e.andGroup.expressions.every((x: any) => matches(x, name));
      const { fieldName, stringFilter: s, inListFilter: list } = e.filter ?? {};
      const fold = (v: string) => ((s ?? list)?.caseSensitive ? v : v.toLowerCase()); // Google's default ignores case
      if (fieldName !== 'eventName') throw new Error('unsupported filter');
      if (s && (s.matchType ?? 'EXACT') === 'EXACT') return fold(s.value) === fold(name);
      if (list) return list.values.map(fold).includes(fold(name));
      throw new Error('unsupported filter');
    };

    const dimensions: string[] = (q.dimensions ?? []).map((d: any) => d.name);
    const metrics: string[] = (q.metrics ?? []).map((m: any) => m.name);
    const known = ['eventCount', 'activeUsers', 'active1DayUsers'];
    if (q.dateRanges?.length !== 1) return bad;
    if (dimensions.some((d) => d !== 'date' && d !== 'eventName') || metrics.some((m) => !known.includes(m))) return bad;
    const [from, to] = [date(q.dateRanges[0].startDate), date(q.dateRanges[0].endDate)];

    // One row per combination of the dimensions that were asked for; without `date`, the whole range is added up.
    const totals = new Map<string, { dimensions: string[]; values: number[] }>();
    // Newest first: without orderBys Google promises no order.
    for (let day = to; day >= from; day = shift(day, -1)) {
      const found = google.data[day];
      const events = Object.entries(found?.events ?? {}).filter(([name]) => matches(q.dimensionFilter, name));
      const groups = dimensions.includes('eventName') ? events.map((e) => [e]) : [events];
      for (const group of groups) {
        const values = metrics.map((m) =>
          m === 'eventCount' ? (group.length ? group.reduce((sum, [, n]) => sum + n, 0) : undefined) : found?.activeUsers,
        );
        if (values.every((v) => v === undefined) && !q.keepEmptyRows) continue;
        const at = dimensions.map((d) => (d === 'date' ? day.replaceAll('-', '') : group[0]![0]));
        const row = totals.get(at.join()) ?? { dimensions: at, values: metrics.map(() => 0) };
        row.values = row.values.map((v, i) => v + (values[i] ?? 0));
        totals.set(at.join(), row);
      }
    }
    const rows = [...totals.values()].map((r) => ({
      dimensionValues: r.dimensions.map((value) => ({ value })),
      metricValues: r.values.map((value) => ({ value: String(value) })),
    }));
    const single = dimensions.includes('eventName') || q.dimensionFilter;
    const offset = Number(q.offset ?? 0);
    const page = rows.slice(offset, offset + Math.min(Number(q.limit ?? 10_000), google.pageCap));
    return {
      status: 200,
      body: {
        dimensionHeaders: dimensions.map((name) => ({ name })),
        metricHeaders: metrics.map((name) => ({ name, type: 'TYPE_INTEGER' })),
        ...(page.length && { rows: page }),
        ...(rows.length && { rowCount: rows.length }),
        metadata: { currencyCode: 'USD', timeZone: google.zone, ...(single && google.flags) },
        kind: 'analyticsData#runReport',
      },
    };
  }

  function respond(req: Request): Reply {
    if (req.url === TOKEN_URL && req.method === 'POST') return token(req);
    const run = /^https:\/\/analyticsdata\.googleapis\.com\/v1beta\/properties\/(\d+):runReport$/.exec(req.url);
    const property = /^https:\/\/analyticsadmin\.googleapis\.com\/v1beta\/properties\/(\d+)$/.exec(req.url);
    if (!(run && req.method === 'POST') && !(property && req.method === 'GET')) return { status: 404, body: errors[404] };
    const bearer = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const held = google.issued.get(bearer);
    if (!held || held.until <= google.now.getTime()) return { status: 401, body: errors[401] };
    if (google.answer) return google.answer;
    if (property) return { status: 200, body: { ...fixture('property'), timeZone: google.zone } };
    return report(req);
  }

  google.fetch = async (url, init = {}) => {
    const req = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: init.body ?? '',
    };
    google.requests.push(req);
    await new Promise((done) => setImmediate(done)); // so that simultaneous calls really overlap
    const { status, body } = respond(req);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { status, headers: new Headers({ 'content-type': 'application/json' }), text, ms: 1 };
  };
  return google;
}

type Google = ReturnType<typeof fakeGoogle>;

const ga4 = () => connectors.get('ga4')!;
const ctx = (google: Google): ConnectorCtx => ({ fetch: google.fetch, now: () => google.now });
const dau: Ga4Config = { measure: 'dau' };
const signups: Ga4Config = { measure: 'eventCount', eventName: 'sign_up' };
const ctr: Ga4Config = { measure: 'eventRatio', numeratorEvent: 'click', denominatorEvent: 'view' };

const setup = () => {
  const who = account();
  return { who, creds: who.creds, google: fakeGoogle([who]) };
};

/** The finished days before `today`, oldest first; whether a fetch also reads today is left open. */
async function fetched(google: Google, creds: Ga4Credentials, config: Ga4Config, from = google.now, today = '2026-12-02T08:00:00Z') {
  const points: Point[] = await ga4().fetch(ctx(google), creds, config, { from, to: google.now });
  return points
    .filter((p) => p.ts < new Date(today))
    .sort((a, b) => +a.ts - +b.ts)
    .map((p) => [p.ts.toISOString(), p.value]);
}
const la = (day: string) => `${day}T08:00:00.000Z`;

const reportDays: Days = {
  '2026-11-28': { activeUsers: 90, events: { sign_up: 1, view: 10, click: 1 } },
  '2026-11-29': { activeUsers: 118, events: { sign_up: 4, view: 100, click: 50, Sign_Up: 1000, other: 7 } },
  '2026-11-30': { activeUsers: 127, events: { sign_up: 6, view: 400, click: 4 } },
  '2026-12-01': { activeUsers: 131, events: { sign_up: 5, view: 200, click: 30 } },
};

const daysBefore = (date: string, days: number) => new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10);

/** The reports that look far back, to learn whether Google still knows an event. A fetch window is days long. */
const lookups = (google: Google) =>
  google.requests
    .filter((r) => r.url.endsWith(':runReport'))
    .map((r) => JSON.parse(r.body).dateRanges[0].startDate as string)
    .filter((start) => {
      const ago = /^(\d+)daysAgo$/.exec(start);
      return ago ? Number(ago[1]) > 30 : /^\d/.test(start) && start < daysBefore(google.now.toISOString().slice(0, 10), 30);
    });

const everything = (error: unknown) => {
  const e = error as Error;
  return `${e.message}\n${e.stack}\n${String(e.cause ?? '')}\n${JSON.stringify(e)}`;
};
async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (e) => e as Error,
  );
  expect(error, 'expected a failure').toBeInstanceOf(SourceError);
  expect(leaks(everything(error))).toEqual([]);
  const { reason } = error as SourceError;
  expect(reason.length).toBeGreaterThan(0);
  return reason;
}
async function testReason(google: Google, creds: Ga4Credentials): Promise<string> {
  const result = await ga4().test(ctx(google), creds);
  expect(result.ok).toBe(false);
  const { reason } = result as { reason: string };
  expect(leaks(reason)).toEqual([]);
  expect(reason.length).toBeGreaterThan(0);
  expect(reason.length).toBeLessThanOrEqual(200);
  return reason;
}
const window = { from: new Date(NOW), to: new Date(NOW) };

let network: ReturnType<typeof fakeNet>;
let logged = '';
beforeEach(() => {
  network = fakeNet();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('all HTTP goes through ctx.fetch'));
  for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const)
    vi.spyOn(console, method).mockImplementation((...args) => void (logged += `${args.map(String).join(' ')}\n`));
});
afterEach(() => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  // The test database is the only thing on this machine a socket may go to.
  expect(network.dialled.filter((ip) => ip !== '127.0.0.1' && ip !== '::1')).toEqual([]);
  network.restore();
  vi.restoreAllMocks();
});

describe('description', () => {
  it('asks for a service-account key and a property id', () => {
    expect(ga4().kind).toBe('ga4');
    expect(ga4().credentialFields.map((f) => f.key).sort()).toEqual(['propertyId', 'serviceAccountJson']);
    expect(ga4().credentialFields.find((f) => f.key === 'serviceAccountJson')).toMatchObject({ secret: true, multiline: true });
    expect(ga4().credentialsSchema.safeParse(account().creds).success).toBe(true);
    for (const bad of [{ serviceAccountJson: '{}', propertyId: '1' }, { ...account().creds, propertyId: '1/../2' }])
      expect(ga4().credentialsSchema.safeParse(bad).success).toBe(false);
  });

  it('offers DAU, signups and click-through, daily, settled after 8 hours', () => {
    const templates = ga4().metricTemplates;
    expect(templates.map((t) => t.config.measure).sort()).toEqual(['dau', 'eventCount', 'eventRatio']);
    for (const t of templates) {
      expect(t).toMatchObject({ grain: 'day', settleMinutes: 480 });
      expect(t.cadenceSeconds).toBeGreaterThanOrEqual(60);
      expect(t.unit).toBe(t.config.measure === 'eventRatio' ? 'percent' : 'count');
      expect(templateConfig.safeParse(t.config).success).toBe(true);
    }
  });

  it.each(['sign"up', "sign'up", 'a" OR "1', 'sign up', 'sign_up\n', '{{from}}', 'x'.repeat(41), ''])(
    'refuses the event name %j',
    (name) => {
      expect(ga4().configSchema.safeParse({ measure: 'eventCount', eventName: name }).success).toBe(false);
      expect(ga4().configSchema.safeParse({ ...ctr, denominatorEvent: name }).success).toBe(false);
    },
  );

  it('takes its own configs only', () => {
    for (const config of [dau, signups, ctr]) expect(ga4().configSchema.safeParse(config).success).toBe(true);
    const generic = { method: 'GET', url: 'https://tool.test', headers: [], valuePath: 'a', combine: 'sum' };
    expect(ga4().configSchema.safeParse(generic).success).toBe(false);
  });
});

describe('signing in', () => {
  it('sends a signed request for read-only access', async () => {
    const { who, creds, google } = setup();
    expect(await ga4().test(ctx(google), creds)).toEqual({ ok: true });
    const [request] = google.requests;
    expect(request).toMatchObject({ url: TOKEN_URL, method: 'POST' });
    expect(request!.headers['content-type']).toMatch(/^application\/x-www-form-urlencoded/);
    expect(new URLSearchParams(request!.body).get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [{ header, claims, verified }] = google.tokenRequests as [Google['tokenRequests'][number]];
    expect(verified).toBe(true);
    expect(header).toMatchObject({ alg: 'RS256', typ: 'JWT' });
    expect(claims).toMatchObject({ iss: who.email, aud: TOKEN_URL, scope: SCOPE });
    expect(claims.sub).toBeUndefined();
    const now = google.now.getTime() / 1000;
    expect(Math.abs(claims.iat - now)).toBeLessThanOrEqual(60);
    expect(claims.exp).toBeGreaterThan(now);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(3600);
    // the private key itself is never sent
    expect(JSON.stringify(google.requests)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(google.requests)).not.toContain(keys[0]!.privateKey.split('\n')[1]);
  });

  it.each([3599, 600])('reuses a token that lasts %i seconds until shortly before it ends', async (lasts) => {
    const { creds, google } = setup();
    google.expiresIn = lasts;
    google.data = reportDays;
    const start = google.now.getTime();
    const at = async (seconds: number) => {
      google.now = new Date(start + seconds * 1000);
      await ga4().fetch(ctx(google), creds, dau, { from: google.now, to: google.now });
      return google.tokenRequests.length;
    };
    expect(await at(0)).toBe(1);
    expect(await at(lasts / 2)).toBe(1);
    expect(await at(lasts - 5)).toBe(2);
  });

  it('asks once for simultaneous requests', async () => {
    const { creds, google } = setup();
    await Promise.all([1, 2, 3, 4, 5].map(() => ga4().fetch(ctx(google), creds, dau, window)));
    expect(google.tokenRequests).toHaveLength(1);
  });

  it('does not remember a failed request', async () => {
    const { creds, google } = setup();
    google.tokenAnswer = { status: 500, body: errors[500] };
    await reasonOf(ga4().fetch(ctx(google), creds, dau, window));
    google.tokenAnswer = null;
    await expect(ga4().fetch(ctx(google), creds, dau, window)).resolves.toEqual([]);
  });

  it.each([
    ['another key under the same address', (a: ReturnType<typeof account>) => account({}, keys[1], a.email)],
    ['another account with the same key', () => account()],
    ['another property', (a: ReturnType<typeof account>) => ({ ...a, creds: { ...a.creds, propertyId: '999' } })],
  ])('never shares a token with %s', async (_, make) => {
    const first = setup();
    await ga4().fetch(ctx(first.google), first.creds, dau, window);
    const second = make(first.who);
    first.google.accounts.push(second);
    first.google.requests.length = 0;
    await ga4().fetch(ctx(first.google), second.creds, dau, window);
    expect(first.google.tokenRequests).toHaveLength(2);
    const [a, b] = [...first.google.issued.keys()];
    const used = first.google.requests.map((r) => r.headers.authorization).filter(Boolean);
    expect(used).toContain(`Bearer ${b}`);
    expect(used).not.toContain(`Bearer ${a}`);
  });

  it('gets nothing from another’s token when the key does not match the address', async () => {
    const { who, creds, google } = setup();
    await ga4().fetch(ctx(google), creds, dau, window);
    const forged = account({}, keys[1], who.email);
    google.requests.length = 0;
    await reasonOf(ga4().fetch(ctx(google), forged.creds, dau, window));
    expect(google.requests.map((r) => r.url)).toEqual([TOKEN_URL]);
  });

  it.each([
    'https://tool.test/token',
    'https://oauth2.googleapis.com.tool.test/token',
    'https://oauth2.googleapis.com@tool.test/token',
    'http://oauth2.googleapis.com/token',
    'http://169.254.169.254/token',
  ])('refuses a key whose token address is %s', async (token_uri) => {
    const who = account({ token_uri });
    const google = fakeGoogle([who]);
    const saved = ga4().credentialsSchema.safeParse(who.creds).success;
    if (saved) await testReason(google, who.creds);
    await reasonOf(ga4().fetch(ctx(google), who.creds, dau, window));
    expect(google.requests).toEqual([]);
  });

  it.each(['not a key', `-----BEGIN PRIVATE KEY-----\n${'QUJD'.repeat(20)}\n-----END PRIVATE KEY-----\n`])(
    'says so when the private key cannot be read',
    async (private_key) => {
      const who = account({ private_key });
      secrets.add('QUJDQUJDQUJD');
      const google = fakeGoogle([who]);
      expect(await testReason(google, who.creds)).toMatch(/key/i);
      await reasonOf(ga4().fetch(ctx(google), who.creds, dau, window));
      expect(google.requests).toEqual([]);
    },
  );
});

describe('values', () => {
  it('reads the documented reply for daily active users', async () => {
    const { creds, google } = setup();
    google.answer = { status: 200, body: fixture('run-report-dau') };
    expect(await fetched(google, creds, dau)).toEqual([
      [la('2026-11-29'), 118],
      [la('2026-11-30'), 127],
      [la('2026-12-01'), 131],
    ]);
  });

  it('re-reads the last 3 days, however short the window, over https', async () => {
    const { creds, google } = setup();
    google.data = reportDays;
    const points = await fetched(google, creds, dau);
    expect(points).toEqual(
      expect.arrayContaining([
        [la('2026-11-29'), 118],
        [la('2026-11-30'), 127],
        [la('2026-12-01'), 131],
      ]),
    );
    expect(google.requests.every((r) => r.url.startsWith('https://'))).toBe(true);
  });

  it('reads further back when the window does', async () => {
    const { creds, google } = setup();
    google.data = { ...reportDays, '2026-11-25': { activeUsers: 80 } };
    expect(await fetched(google, creds, dau, new Date('2026-11-25T18:00:00Z'))).toContainEqual([la('2026-11-25'), 80]);
  });

  it('counts one event, matching its name exactly', async () => {
    const { creds, google } = setup();
    google.data = reportDays;
    const points = await fetched(google, creds, signups);
    expect(points.slice(-3)).toEqual([
      [la('2026-11-29'), 4],
      [la('2026-11-30'), 6],
      [la('2026-12-01'), 5],
    ]);
  });

  it('divides the two counts of each day, as a fraction', async () => {
    const { creds, google } = setup();
    google.data = reportDays;
    const points = await fetched(google, creds, ctr);
    expect(points.slice(-3)).toEqual([
      [la('2026-11-29'), 0.5],
      [la('2026-11-30'), 0.01],
      [la('2026-12-01'), 0.15],
    ]);
  });

  it('can divide an event by itself', async () => {
    const { creds, google } = setup();
    google.data = reportDays;
    const points = await fetched(google, creds, { ...ctr, numeratorEvent: 'view' });
    expect(points.slice(-1)).toEqual([[la('2026-12-01'), 1]]);
  });

  it.each([dau, signups, ctr])('gives no point, never 0, for a day Google has not reported ($measure)', async (config) => {
    const { creds, google } = setup();
    google.data = { '2026-11-29': reportDays['2026-11-29']!, '2026-12-01': reportDays['2026-12-01']! };
    expect((await fetched(google, creds, config)).map(([ts]) => ts)).toEqual([la('2026-11-29'), la('2026-12-01')]);
  });

  // R72: zero is a real value, so that an alert fires when sign-ups or clicks stop.
  const stopped: Days = {
    '2026-11-29': { events: { sign_up: 4, view: 100, click: 50 } },
    '2026-11-30': { events: { view: 80 } }, // reported, with no sign-up and no click
    // 1 December is not reported
  };

  it.each([
    ['sign-ups', signups, 4, 0],
    ['the clicks of a ratio', ctr, 0.5, 0],
  ] as const)('gives 0 when %s fall to zero, and no point for a day not reported', async (_, config, before, after) => {
    const { creds, google } = setup();
    google.data = stopped;
    expect(await fetched(google, creds, config)).toEqual([
      [la('2026-11-29'), before],
      [la('2026-11-30'), after],
    ]);
  });

  it('counts a day as reported when it has any event at all', async () => {
    const { creds, google } = setup();
    google.data = { '2026-11-29': reportDays['2026-11-29']!, '2026-11-30': { events: { other: 1 } } };
    expect(await fetched(google, creds, signups)).toEqual([
      [la('2026-11-29'), 4],
      [la('2026-11-30'), 0],
    ]);
  });

  it.each([
    ['is 0', { view: 0, click: 3 }],
    ['is missing', { click: 3 }],
    ['and the numerator are missing', { other: 3 }],
  ])('gives no ratio when the denominator %s', async (_, events) => {
    const { creds, google } = setup();
    google.data = { '2026-11-30': { events }, '2026-12-01': { events: { view: 4, click: 1 } } };
    expect(await fetched(google, creds, ctr)).toEqual([[la('2026-12-01'), 0.25]]);
  });

  it.each([
    ['sign-ups', signups, 4],
    ['clicks', ctr, 0.5],
  ] as const)('gives no point for %s missing from a thresholded report', async (_, config, value) => {
    const { creds, google } = setup();
    google.data = stopped;
    google.flags = fixture('run-report-thresholded');
    expect(await fetched(google, creds, config)).toEqual([[la('2026-11-29'), value]]);
  });

  it.each([signups, ctr])('gives 0 for an event last seen 60 days ago ($measure)', async (config) => {
    const { creds, google } = setup();
    google.data = {
      [daysBefore('2026-12-02', 60)]: { events: { sign_up: 2, click: 2 } },
      '2026-11-30': { events: { view: 10 } },
      '2026-12-01': { events: { view: 20 } },
    };
    expect(await fetched(google, creds, config)).toEqual([
      [la('2026-11-30'), 0],
      [la('2026-12-01'), 0],
    ]);
    expect(lookups(google).length).toBeGreaterThan(0);
  });

  it.each([signups, ctr])('gives no points and no error when the window has no events at all ($measure)', async (config) => {
    const { creds, google } = setup();
    google.data = { [daysBefore('2026-12-02', 20)]: { events: { sign_up: 2, click: 2, view: 9 } } };
    expect(await fetched(google, creds, config)).toEqual([]);
  });

  it.each([
    ['a count', { measure: 'eventCount', eventName: 'sign_upp' }, 'sign_upp'],
    ['a numerator', { ...ctr, numeratorEvent: 'clik' }, 'clik'],
    ['a denominator', { ...ctr, denominatorEvent: 'veiw' }, 'veiw'],
    // the schema refuses quotes, so only a direct call can carry them; the request must stay well formed
    ['a count with quotes', { measure: 'eventCount', eventName: `say "hi" y'all` }, `say "hi" y'all`],
    ['a name that differs in case', { measure: 'eventCount', eventName: 'SIGN_UP' }, 'SIGN_UP'],
  ] as [string, Ga4Config, string][])('names an event Google has not seen: %s', async (_, config, name) => {
    const { creds, google } = setup();
    google.data = reportDays;
    expect(await reasonOf(ga4().fetch(ctx(google), creds, config, window))).toContain(name);
  });

  it('names an event last seen more than 365 days ago, also when the window is empty', async () => {
    const { creds, google } = setup();
    const old = { [daysBefore('2026-12-02', 400)]: { events: { sign_up: 2 } } };
    for (const data of [old, { ...old, '2026-12-01': { events: { view: 1 } } }]) {
      google.data = data;
      expect(await reasonOf(ga4().fetch(ctx(google), creds, signups, window))).toContain('sign_up');
    }
  });

  it('gives 0 for an event last seen 200 days ago, and says that a new one takes time (R72)', async () => {
    const { creds, google } = setup();
    google.data = { [daysBefore('2026-12-02', 200)]: { events: { sign_up: 2 } }, '2026-12-01': { events: { view: 1 } } };
    expect(await fetched(google, creds, signups)).toEqual([[la('2026-12-01'), 0]]);
    const reason = await reasonOf(ga4().fetch(ctx(google), creds, { measure: 'eventCount', eventName: 'nope' }, window));
    expect(reason).toContain('48 hours');
  });

  const HIDING = [
    ['thresholded', { subjectToThresholding: true }],
    ['sampled', { samplingMetadatas: [{ samplesReadCount: '1', samplingSpaceSize: '4' }] }],
    ['with data lost to (other)', { dataLossFromOtherRow: true }],
  ] as const;

  it.each(HIDING)('gives no 0 for a row missing from a report %s', async (_, flags) => {
    const { creds, google } = setup();
    google.data = stopped;
    google.flags = flags;
    expect(await fetched(google, creds, signups)).toEqual([[la('2026-11-29'), 4]]);
    expect(await fetched(google, creds, ctr)).toEqual([[la('2026-11-29'), 0.5]]);
  });

  it.each(HIDING)('never says "not seen" from a lookup %s', async (_, flags) => {
    const { creds, google } = setup();
    google.data = { '2026-12-01': { events: { view: 10 } } };
    google.flags = flags;
    expect(await fetched(google, creds, signups)).toEqual([]);
    expect(await fetched(google, creds, ctr)).toEqual([]);
  });

  it('fails when the property is no longer in the metric’s zone (R92)', async () => {
    const { creds, google } = setup();
    google.data = reportDays;
    for (const config of [dau, signups]) {
      const zoned = { ...window, timeZone: 'America/New_York' };
      const reason = await reasonOf(ga4().fetch(ctx(google), creds, config, zoned));
      expect(reason).toContain('America/Los_Angeles');
      expect(reason).toContain('America/New_York');
      expect(reason).toMatch(/metric's time zone must be changed/i);
    }
  });

  it('supports days only (R93)', () => expect(ga4().grains).toEqual(['day']));

  it('takes event names in any language, still without quotes or control characters', () => {
    const takes = (eventName: string) => ga4().configSchema.safeParse({ measure: 'eventCount', eventName }).success;
    for (const name of ['inscripción', 'регистрация', 'साइन_अप', '登録']) expect(takes(name), name).toBe(true);
    for (const name of ['a"é', "é'", 'é\u0000', 'é\n', '1é', '_é']) expect(takes(name), name).toBe(false);
  });

  it.each([
    [403, 'SERVICE_DISABLED', /enable the Google Analytics Data API/i],
    [403, 'IAM_PERMISSION_DENIED', /viewer access.*property id/i],
  ])('tells a %i with reason %s apart, by its details and never its text', async (status, why, says) => {
    const { creds, google } = setup();
    const details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: why }];
    google.answer = { status, body: { error: { ...errors[403].error, message: `SERVICE_DISABLED ${MARKER}`, details } } };
    if (why !== 'SERVICE_DISABLED') google.answer.body = { error: { ...errors[403].error, details } };
    expect(await testReason(google, creds)).toMatch(says);
  });

  it('does not blame property access when the sign-in itself is refused', async () => {
    const { creds, google } = setup();
    google.tokenAnswer = { status: 403, body: errors[403] };
    const reason = await testReason(google, creds);
    expect(reason).toMatch(/sign/i);
    expect(reason).not.toMatch(/property/i);
  });

  it('signs in afresh for a connection test', async () => {
    const { creds, google } = setup();
    await ga4().test(ctx(google), creds);
    google.tokenAnswer = { status: 400, body: errors.invalid_grant };
    expect((await ga4().test(ctx(google), creds)).ok).toBe(false);
  });

  it('drops expired tokens when it adds one', async () => {
    const { creds, google } = setup();
    await ga4().fetch(ctx(google), creds, dau, window);
    const deleted = vi.spyOn(Map.prototype, 'delete');
    const later = setup();
    later.google.now = new Date(google.now.getTime() + 2 * 3_600_000);
    await ga4().fetch(ctx(later.google), later.creds, dau, window);
    expect(deleted).toHaveBeenCalled();
  });

  it('refuses a key above 4096 bits before signing with it', async () => {
    const big = generateKeyPairSync('rsa', {
      modulusLength: 4608,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const who = account({}, big);
    const google = fakeGoogle([who]);
    expect(await testReason(google, who.creds)).toContain('4096');
    expect(google.requests).toEqual([]);
  });

  it.each([dau, signups, ctr])('looks no further back when every event has rows ($measure)', async (config) => {
    const { creds, google } = setup();
    google.data = reportDays;
    await fetched(google, creds, config);
    expect(lookups(google)).toEqual([]);
  });

  it('gives no points for an empty report, which is still a working connection', async () => {
    const { creds, google } = setup();
    google.answer = { status: 200, body: fixture('run-report-empty') };
    expect(await fetched(google, creds, dau)).toEqual([]);
  });

  it('takes the values of a sampled report as they are', async () => {
    const { creds, google } = setup();
    google.data = { '2026-12-01': reportDays['2026-12-01']! };
    google.flags = fixture('run-report-sampled');
    expect(await fetched(google, creds, signups)).toEqual([[la('2026-12-01'), 5]]);
  });

  it.each([dau, ctr])('reads every page ($measure)', async (config) => {
    const { creds, google } = setup();
    google.data = reportDays;
    const whole = await fetched(google, creds, config);
    google.pageCap = 2;
    google.requests.length = 0;
    expect(await fetched(google, creds, config)).toEqual(whole);
    expect(google.requests.length).toBeGreaterThan(1);
  });

  it('does not loop when a report promises rows it never sends', async () => {
    const { creds, google } = setup();
    google.answer = { status: 200, body: { ...fixture('run-report-empty'), rowCount: 10 } };
    await ga4().fetch(ctx(google), creds, dau, window).catch(() => {});
    expect(google.requests.length).toBeLessThan(20);
  });

  it.each([
    { rows: [{ dimensionValues: [{ value: '20261201' }], metricValues: [{ value: 'abc' }] }] },
    { rows: [{ dimensionValues: [{ value: '20261201' }], metricValues: [{ value: '' }] }] },
    { rows: [{ dimensionValues: [{ value: MARKER }], metricValues: [{ value: '1' }] }] },
    `<html>${MARKER}</html>`,
  ])('fails, without quoting it, on the reply %j', async (body) => {
    const { creds, google } = setup();
    google.answer = { status: 200, body: typeof body === 'string' ? body : { ...fixture('run-report-dau'), ...body, rowCount: 1 } };
    const reason = await reasonOf(ga4().fetch(ctx(google), creds, dau, window));
    expect(reason).not.toMatch(/Unexpected|is not valid JSON/);
  });
});

describe('time zones', () => {
  it.each(['Pacific/Auckland', 'Asia/Kolkata', 'America/Los_Angeles'])('tells the property’s zone: %s', async (zone) => {
    const { creds, google } = setup();
    google.zone = zone;
    expect(await ga4().timeZone!(ctx(google), creds)).toBe(zone);
  });

  it.each([
    // [zone, now, the three days before today there, their midnights]
    ['Pacific/Auckland', '2026-12-02T23:30:00Z', ['11-30', '12-01', '12-02'], ['11-29T11:00', '11-30T11:00', '12-01T11:00']],
    ['Asia/Kolkata', '2026-12-02T20:00:00Z', ['11-30', '12-01', '12-02'], ['11-29T18:30', '11-30T18:30', '12-01T18:30']],
    ['America/Los_Angeles', '2026-12-02T03:00:00Z', ['11-28', '11-29', '11-30'], ['11-28T08:00', '11-29T08:00', '11-30T08:00']],
    // clocks go forward during 8 March
    ['America/Los_Angeles', '2026-03-10T18:00:00Z', ['03-07', '03-08', '03-09'], ['03-07T08:00', '03-08T08:00', '03-09T07:00']],
    // 6 September has no midnight: the day starts at 01:00
    ['America/Santiago', '2026-09-08T12:00:00Z', ['09-05', '09-06', '09-07'], ['09-05T04:00', '09-06T04:00', '09-07T03:00']],
  ])('puts days at midnight in %s (now %s)', async (zone, now, days, midnights) => {
    const { creds, google } = setup();
    google.zone = zone;
    google.now = new Date(now);
    google.data = Object.fromEntries(days.map((d, i) => [`2026-${d}`, { activeUsers: i + 1 }]));
    const expected = midnights.map((m, i) => [`2026-${m}:00.000Z`, i + 1]);
    // anything at or after the start of today there is left out
    const today = new Date(Date.parse(expected[2]![0] as string) + 20 * 3_600_000).toISOString();
    expect(await fetched(google, creds, dau, google.now, today)).toEqual(expected);
  });
});

describe('failures', () => {
  it.each([
    [401, /credential|key|sign|authori[sz]|authenticat/i],
    [403, /permission|access/i],
    [429, /quota/i],
    [400, /./],
    [404, /./],
    [500, /./],
  ])('answers %i with a short safe reason', async (status, says) => {
    const { creds, google } = setup();
    google.answer = { status, body: errors[status] };
    expect(await testReason(google, creds)).toMatch(says);
    expect(await reasonOf(ga4().fetch(ctx(google), creds, dau, window))).toMatch(says);
    await expect(ga4().timeZone!(ctx(google), creds)).rejects.toThrow();
  });

  it.each([400, 401, 403, 429])('answers a token request refused with %i the same way', async (status) => {
    const { creds, google } = setup();
    google.tokenAnswer = { status, body: status === 400 ? errors.invalid_grant : errors[status] };
    await testReason(google, creds);
    await reasonOf(ga4().fetch(ctx(google), creds, dau, window));
    expect(google.requests.every((r) => r.url === TOKEN_URL)).toBe(true);
  });

  it.each([`<html>${MARKER}</html>`, {}, 'null'])('fails on a token reply %j', async (body) => {
    const { creds, google } = setup();
    google.tokenAnswer = { status: 200, body };
    await testReason(google, creds);
    await reasonOf(ga4().fetch(ctx(google), creds, dau, window));
    expect(google.requests.every((r) => r.url === TOKEN_URL)).toBe(true);
  });

  it('passes on why the tool could not be reached, and nothing else an error says', async () => {
    const { creds, google } = setup();
    const down: ConnectorCtx = {
      ...ctx(google),
      fetch: async () => {
        throw new SourceError('Could not reach the tool');
      },
    };
    expect(await reasonOf(ga4().fetch(down, creds, dau, window))).toBe('Could not reach the tool');
    const leaky: ConnectorCtx = {
      ...ctx(google),
      fetch: async (url, init) => {
        throw new Error(`failed: ${url} ${JSON.stringify(init)} ${creds.serviceAccountJson} ${MARKER}`);
      },
    };
    const error = await ga4().fetch(leaky, creds, dau, window).then(
      () => null,
      (e) => e,
    );
    expect(error).not.toBeNull();
    expect(leaks(everything(error))).toEqual([]);
    const result = await ga4().test(leaky, creds).catch((e) => ({ ok: false, reason: everything(e) }));
    expect(result.ok).toBe(false);
    expect(leaks(JSON.stringify(result))).toEqual([]);
  });
});

describe('through the routes', () => {
  let t: TestDb;
  let answered = '';
  let org: string;
  let admin: { accountId: string; personId: string; orgId: string };
  const env = () => loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY });

  beforeAll(async () => {
    t = await createTestDb();
    const ids = await seedPersonas(t.db);
    org = ids.org;
    admin = { accountId: '00000000-0000-4000-8000-000000000000', personId: ids.priya, orgId: ids.org };
  });
  afterAll(async () => t?.drop());

  async function send(method: string, path: string, body?: unknown) {
    const { app } = testApp({ as: admin, db: t.db, env: env() });
    const res = await app.request(path, {
      method,
      ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    return { status: res.status, json: JSON.parse(await res.text()) };
  }
  const sql = async (query: string) => (await ownerQuery(t.ownerUrl, query)).rows;

  /** A connection to a property of its own in `zone`, and a metric on it. */
  async function property(zone: string) {
    const { creds, google } = setup();
    google.now = new Date();
    google.zone = zone;
    routed.fetch = google.fetch;
    const made = await send('POST', '/api/admin/connections', { kind: 'ga4', name: 'Zoned', credentials: creds });
    return { google, connectionId: made.json.connection.id as string };
  }
  const metricBody = (connectionId: string, over: object = {}) => ({
    name: `Zoned ${randomBytes(4).toString('hex')}`, unit: 'count', grain: 'day', rollup: 'sum', connectionId,
    config: dau, cadenceSeconds: 3600, ...over,
  });
  /** The local reading of each stored point. */
  const stored = async (metricId: string, zone: string) =>
    (
      await sql(`SELECT to_char(ts AT TIME ZONE '${zone}', 'YYYY-MM-DD HH24:MI') AS at, value FROM datapoints
        WHERE metric_id = '${metricId}' ORDER BY ts`)
    ).map((r) => [r.at, r.value]);
  // Los Angeles and New York both set their clocks back on 1 November 2026.
  const DATES = ['2026-03-07', '2026-03-08', '2026-03-09', '2026-10-31', '2026-11-01', '2026-11-02'];
  const readings = DATES.map((d, i) => [`${d} 00:00`, i + 1]);

  async function withPoints(zone: string) {
    const source = await property(zone);
    const res = await send('POST', '/api/admin/metrics', metricBody(source.connectionId));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const id = res.json.metric.id as string;
    for (const [i, d] of DATES.entries()) {
      await sql(`INSERT INTO datapoints (org_id, metric_id, ts, value)
        VALUES ('${org}', '${id}', timestamp '${d} 00:00' AT TIME ZONE '${zone}', ${i + 1})`);
    }
    await sql(`INSERT INTO rollups_daily (org_id, metric_id, day, avg, sum, last, min, max, count)
      VALUES ('${org}', '${id}', '2026-03-08', 1, 1, 1, 1, 1, 1)`);
    return { ...source, id };
  }
  const rollups = (id: string) => sql(`SELECT day::text, sum FROM rollups_daily WHERE metric_id = '${id}'`);
  const fetchOnce = async (metricId: string) => {
    const [source] = await sql(`SELECT id FROM metric_sources WHERE metric_id = '${metricId}'`);
    return createFetchSource(testApp({ db: t.db, env: env() }).deps)(org, source.id, { from: new Date(), to: new Date() });
  };

  const restart = (own: string, metric: string) => ({
    status: 400,
    json: { error: 'invalid', message: expect.stringMatching(new RegExp(`${own}.*${metric}.*history`)) },
  });

  it('keeps the history until a save names the new zone of the property (R92, R94)', async () => {
    const { google, id } = await withPoints('America/Los_Angeles');
    google.zone = 'America/New_York';
    google.data = { '2026-12-01': { activeUsers: 7 } };
    await expect(fetchOnce(id)).rejects.toThrow(/America\/New_York.*America\/Los_Angeles.*time zone must be changed/);
    expect((await send('PATCH', `/api/admin/metrics/${id}`, { name: 'Same' })).json.metric.timeZone).toBe(
      'America/Los_Angeles',
    );
    expect(await send('PATCH', `/api/admin/metrics/${id}`, { config: dau })).toMatchObject(
      restart('America/New_York', 'America/Los_Angeles'),
    );
    // Sending the old zone gets the same advice, not the opposite one.
    expect(await send('PATCH', `/api/admin/metrics/${id}`, { config: dau, timeZone: 'America/Los_Angeles' })).toEqual(
      await send('PATCH', `/api/admin/metrics/${id}`, { config: dau }),
    );
    expect(await stored(id, 'America/Los_Angeles')).toEqual(readings);

    const saved = await send('PATCH', `/api/admin/metrics/${id}`, { timeZone: 'America/New_York' });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.metric.timeZone).toBe('America/New_York');
    expect(await stored(id, 'America/New_York')).toEqual([]);
    expect(await rollups(id)).toEqual([]);
    await expect(fetchOnce(id)).resolves.toBeDefined();
  });

  it('moves to a connection in another zone only when the save names it (R94)', async () => {
    const { id } = await withPoints('America/Los_Angeles');
    const other = await property('Asia/Kolkata');
    const move = { connectionId: other.connectionId };
    expect(await send('PATCH', `/api/admin/metrics/${id}`, move)).toMatchObject(
      restart('Asia/Kolkata', 'America/Los_Angeles'),
    );
    expect(await stored(id, 'America/Los_Angeles')).toEqual(readings);
    const moved = await send('PATCH', `/api/admin/metrics/${id}`, { ...move, timeZone: 'Asia/Kolkata' });
    expect(moved.json.metric.timeZone).toBe('Asia/Kolkata');
    expect(await stored(id, 'Asia/Kolkata')).toEqual([]);
  });

  it('restarts when a metric leaves Google for a connection in a named other zone (R94)', async () => {
    const { id } = await withPoints('America/Los_Angeles');
    const generic = await send('POST', '/api/admin/connections', { kind: 'generic', name: 'G', credentials: { token: 'x' } });
    const config = {
      method: 'GET', url: 'https://tool.test', headers: [], valuePath: 'a', timestampPath: 'at', combine: 'sum',
    };
    const moved = await send('PATCH', `/api/admin/metrics/${id}`, {
      connectionId: generic.json.connection.id,
      config,
      timeZone: 'America/New_York',
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(await stored(id, 'America/New_York')).toEqual([]);
  });

  it('fails a save that needs the zone, with the reason, when Google refuses or is too slow', async () => {
    const { google, id } = await withPoints('America/Los_Angeles');
    google.answer = { status: 403, body: errors[403] };
    const refused = await send('PATCH', `/api/admin/metrics/${id}`, { config: dau });
    expect(refused).toMatchObject({ status: 400, json: { message: expect.stringMatching(/time zone.*viewer access/i) } });

    routed.fetch = () => new Promise(() => {});
    const asked = google.requests.length;
    expect((await send('PATCH', `/api/admin/metrics/${id}`, { name: 'Slow' })).status).toBe(200);
    expect(google.requests.length).toBe(asked);
    const started = Date.now();
    const slow = await send('PATCH', `/api/admin/metrics/${id}`, { config: dau });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(slow).toMatchObject({ status: 400, json: { message: expect.stringMatching(/too long/i) } });
    routed.fetch = google.fetch;
    expect(await stored(id, 'America/Los_Angeles')).toEqual(readings);
  });

  it('can still be renamed while Google is unreachable', async () => {
    const { google, id } = await withPoints('America/Los_Angeles');
    google.answer = { status: 500, body: errors[500] };
    const saved = await send('PATCH', `/api/admin/metrics/${id}`, { name: 'Renamed' });
    expect(saved.json.metric).toMatchObject({ name: 'Renamed', timeZone: 'America/Los_Angeles' });
  });

  it('refuses another time zone on create, edit and preview (R92)', async () => {
    const { connectionId, id } = await withPoints('America/Los_Angeles');
    const refused = { status: 400, json: { error: 'invalid' } };
    const other = { timeZone: 'America/New_York' };
    const preview = { connectionId, config: dau, grain: 'day', rollup: 'last' };
    expect(await send('POST', '/api/admin/metrics', metricBody(connectionId, other))).toMatchObject(refused);
    expect(await send('PATCH', `/api/admin/metrics/${id}`, other)).toMatchObject(refused);
    expect(await send('POST', '/api/admin/preview', { ...preview, ...other })).toMatchObject(refused);
    const same = { timeZone: 'America/Los_Angeles' };
    expect((await send('PATCH', `/api/admin/metrics/${id}`, same)).status).toBe(200);
    expect((await send('POST', '/api/admin/preview', { ...preview, ...same })).json.ok).toBe(true);
    expect(await stored(id, 'America/Los_Angeles')).toEqual(readings);
  });

  it('takes days only, and a cadence of 15 minutes or more (R93)', async () => {
    const { connectionId, id } = await withPoints('America/Los_Angeles');
    for (const grain of ['week', 'instant']) {
      const message = expect.stringContaining('day');
      const refused = { status: 400, json: { error: 'invalid', message } };
      expect(await send('POST', '/api/admin/metrics', metricBody(connectionId, { grain }))).toMatchObject(refused);
      expect(await send('PATCH', `/api/admin/metrics/${id}`, { grain })).toMatchObject(refused);
      const preview = { connectionId, config: dau, grain, rollup: 'last' };
      expect(await send('POST', '/api/admin/preview', preview)).toMatchObject(refused);
    }
    // a metric of another kind cannot move here with its grain
    const generic = await send('POST', '/api/admin/connections', { kind: 'generic', name: 'G', credentials: { token: 'x' } });
    const config = { method: 'GET', url: 'https://tool.test', headers: [], valuePath: 'a', combine: 'sum' };
    const made = await send('POST', '/api/admin/metrics', metricBody(generic.json.connection.id, { grain: 'instant', config }));
    const move = await send('PATCH', `/api/admin/metrics/${made.json.metric.id}`, { connectionId, config: dau });
    expect(move).toMatchObject({ status: 400 });

    const fast = { status: 400, json: { error: 'invalid', message: expect.stringContaining('15 minutes') } };
    expect(await send('POST', '/api/admin/metrics', metricBody(connectionId, { cadenceSeconds: 899 }))).toMatchObject(fast);
    expect(await send('PATCH', `/api/admin/metrics/${id}`, { cadenceSeconds: 60 })).toMatchObject(fast);
    expect((await send('PATCH', `/api/admin/metrics/${id}`, { cadenceSeconds: 900 })).status).toBe(200);
  });

  async function call(method: 'GET' | 'POST', path: string, body?: unknown) {
    const { app } = testApp({ as: admin, db: t.db, env: env() });
    const res = await app.request(path, {
      method,
      ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    const text = await res.text();
    answered += text;
    const json = JSON.parse(text);
    expect(res.status, text).toBe(200);
    api[`${method} ${path.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, ':id')}` as keyof typeof api].response.parse(json);
    return json;
  }

  it('connects, previews, saves and fetches, and keeps the key out of every answer, row and log', async () => {
    const { creds, google } = setup();
    google.now = new Date(); // the routes use the real clock
    google.zone = 'Pacific/Auckland';
    const day = (ago: number) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: google.zone }).format(Date.now() - ago * 86_400_000);
    google.data = { [day(1)]: { activeUsers: 41 }, [day(2)]: { activeUsers: 40 } };
    routed.fetch = google.fetch;

    const { connectors: list } = await call('GET', '/api/admin/connectors');
    expect(list.map((c: { kind: string }) => c.kind)).toContain('ga4');

    google.answer = { status: 403, body: errors[403] };
    const { connection } = await call('POST', '/api/admin/connections', { kind: 'ga4', name: 'Invented GA4', credentials: creds });
    expect(connection.status).toBe('failing');
    expect(connection.statusReason).toMatch(/permission|access/i);
    expect(connection.fields.map((f: { key: string }) => f.key)).toContain('serviceAccountJson');
    const preview = { connectionId: connection.id, config: dau, grain: 'day', rollup: 'last' };
    expect(await call('POST', '/api/admin/preview', preview)).toMatchObject({ ok: false, sample: null });

    google.answer = null;
    expect(await call('POST', `/api/admin/connections/${connection.id}/test`, {})).toEqual({ ok: true });
    const shown = await call('POST', '/api/admin/preview', preview);
    expect(shown).toMatchObject({ ok: true, sample: null });
    expect(shown.points.map((p: { value: number }) => p.value)).toEqual(expect.arrayContaining([40, 41]));

    const { metric } = await call('POST', '/api/admin/metrics', {
      name: 'Invented DAU',
      unit: 'count',
      grain: 'day',
      rollup: 'last',
      settleMinutes: 480,
      connectionId: connection.id,
      config: dau,
      cadenceSeconds: 3600,
    });
    expect(metric.timeZone).toBe('Pacific/Auckland');

    const [source] = (await ownerQuery(t.ownerUrl, `SELECT id FROM metric_sources WHERE metric_id = '${metric.id}'`)).rows;
    const fetchSource = createFetchSource(testApp({ db: t.db, env: env() }).deps);
    const now = new Date();
    expect((await fetchSource(org, source.id, { from: now, to: now })).length).toBeGreaterThanOrEqual(2);
    google.answer = { status: 429, body: errors[429] };
    expect(await reasonOf(fetchSource(org, source.id, { from: now, to: now }))).toMatch(/quota/i);

    let stored = '';
    for (const table of ['connections', 'metrics', 'metric_sources', 'audit_log'])
      stored += JSON.stringify((await ownerQuery(t.ownerUrl, `SELECT * FROM ${table}`)).rows);
    expect(leaks(stored)).toEqual([]);
    expect(leaks(answered)).toEqual([]);
  });
});

// Last in the file: everything the tests above logged.
it('logged no part of a key, a token or a reply', () => {
  expect(leaks(logged)).toEqual([]);
});
