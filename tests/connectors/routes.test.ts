import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createFetchSource, connectors } from '../../src/connectors/registry.ts';
import { api } from '../../src/contracts/api.ts';
import { SourceError, type Connector } from '../../src/contracts/connector.ts';
import { loadEnv } from '../../src/lib/env.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { testApp, type SignedIn } from '../helpers/app.ts';
import { seedPersonas, type Personas } from '../helpers/seed.ts';
import { serve } from './harness.ts';

const TOKEN = 'invented-token-7f3a91';
const NEXT_TOKEN = 'invented-token-c04b55';
const BODY = 'body-marker-5d2e';
const VALUE = 424242.5;
const UNKNOWN = '00000000-0000-4000-8000-000000000000';

let t: TestDb;
let ids: Personas;
let tool: Awaited<ReturnType<typeof serve>>;
let admin: SignedIn;
let outsider: SignedIn;
let member: SignedIn;
/** Everything logged and every response body of the whole file. */
let logged = '';
let answered = '';

const env = () => ({
  ...loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY }),
  allowPrivateHosts: ['127.0.0.1'],
});

const person = (personId: string, orgId: string): SignedIn => ({ accountId: UNKNOWN, personId, orgId });

async function call(as: SignedIn, method: string, path: string, body?: unknown) {
  const { app } = testApp({ as, db: t.db, env: env() });
  const res = await app.request(path, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const text = await res.text();
  answered += text;
  const json = JSON.parse(text);
  if (res.status === 200) {
    const route = `${method} ${path.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, ':id')}`;
    api[route as keyof typeof api].response.parse(json);
  }
  return { status: res.status, json, text };
}

async function ok(method: string, path: string, body?: unknown, as = admin) {
  const res = await call(as, method, path, body);
  expect(res.status, `${method} ${path} ${res.text}`).toBe(200);
  return res.json;
}

const rows = async (sql: string) => (await ownerQuery(t.ownerUrl, sql)).rows;
const auditRows = () => rows(`SELECT actor_person_id, action, target, detail::text AS detail FROM audit_log WHERE org_id = '${ids.org}'`);
const source = async (metricId: string) => (await rows(`SELECT * FROM metric_sources WHERE metric_id = '${metricId}'`))[0];

/** The tool answers /n with a number and the other paths with trouble. */
beforeAll(async () => {
  tool = await serve((hit, res) => {
    const path = hit.url.split('?')[0];
    if (path === '/n') return void res.end(JSON.stringify({ data: { total: VALUE }, note: BODY }));
    if (path === '/fail') return void res.writeHead(500).end(`${BODY} ${hit.headers.authorization}`);
    if (path === '/text') return void res.end(`${BODY} ${hit.headers.authorization}`);
    // the secret again and again, in three spellings, across the 4,000th character
    if (path === '/edge') {
      const secret = hit.headers.authorization!.slice('Bearer '.length);
      const spellings = [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)];
      return void res.end('x'.repeat(3990) + spellings.join(' ').repeat(3));
    }
    if (path === '/inside') return void res.writeHead(302, { location: 'http://10.0.0.5/' }).end();
    res.end(JSON.stringify({ echo: hit.headers.authorization }));
  });
  t = await createTestDb();
  ids = await seedPersonas(t.db);
  // The seeded connections hold made-up ciphertext, so they cannot stand in for real ones.
  await rows('DELETE FROM metric_sources; DELETE FROM connections');
  admin = person(ids.priya, ids.org);
  outsider = person(ids.outsider, ids.otherOrg);
  member = person(ids.rev, ids.org);
});
afterAll(async () => {
  await tool?.close();
  await t?.drop();
});
beforeEach(() => {
  tool.hits.length = 0;
  for (const method of ['log', 'error', 'warn', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void (logged += `${args.map(String).join(' ')}\n`));
  }
});

const connect = async (credentials: Record<string, string> = { token: TOKEN }, as = admin) =>
  (await ok('POST', '/api/admin/connections', { kind: 'generic', name: 'Invented tool', credentials }, as)).connection;

const config = (path = '/n', over: object = {}) => ({
  method: 'GET' as const,
  url: tool.url(path),
  headers: [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }],
  valuePath: 'data.total',
  combine: 'sum' as const,
  ...over,
});

let metricNumber = 0;
const input = (connectionId: string, over: object = {}) => ({
  name: `Invented metric ${++metricNumber}`,
  unit: 'count',
  grain: 'instant',
  rollup: 'last',
  connectionId,
  config: config(),
  cadenceSeconds: 300,
  ...over,
});
/** A day or week metric takes the tool's own time for its number (R67). */
const forGrain = (grain: string) => ({ grain, timeZone: 'UTC', config: config('/n', { timestampPath: 'data.at' }) });
const createMetric = async (connectionId: string, over: object = {}) =>
  (await ok('POST', '/api/admin/metrics', input(connectionId, over))).metric;
const listed = async (metricId: string) =>
  (await ok('GET', '/api/admin/metrics')).metrics.find((m: { id: string }) => m.id === metricId);
const preview = (connectionId: string, c: object = config(), as = admin) =>
  call(as, 'POST', '/api/admin/preview', { connectionId, config: c, grain: 'instant', rollup: 'last' });

/** A connector of our own, to see what the routes do with a failing or talkative one. */
function fakeConnector() {
  const tested: Record<string, string>[] = [];
  const state = {
    mode: 'ok' as 'ok' | 'refuse' | 'throw',
    fetchError: (apiKey: string): Error => new Error(`rejected ${apiKey}`),
  };
  const connector: Connector = {
    kind: 'fake',
    displayName: 'Fake',
    credentialFields: [
      { key: 'account', label: 'Account', secret: false },
      { key: 'apiKey', label: 'API key', secret: true },
    ],
    credentialsSchema: z.strictObject({ account: z.string(), apiKey: z.string().min(1) }),
    configSchema: z.any(),
    metricTemplates: [],
    async test(_ctx, creds) {
      tested.push(creds);
      if (state.mode === 'throw') throw new Error(`rejected ${creds.apiKey}`);
      return state.mode === 'ok' ? { ok: true } : { ok: false, reason: `rejected ${creds.apiKey}` };
    },
    async fetch(_ctx, creds) {
      throw state.fetchError(creds.apiKey!);
    },
  };
  connectors.set('fake', connector);
  return { tested, state, remove: () => connectors.delete('fake') };
}

describe('access', () => {
  const routes: [string, string][] = [
    ['GET', '/api/admin/connectors'],
    ['GET', '/api/admin/connections'],
    ['POST', '/api/admin/connections'],
    ['PATCH', `/api/admin/connections/${UNKNOWN}`],
    ['DELETE', `/api/admin/connections/${UNKNOWN}`],
    ['POST', `/api/admin/connections/${UNKNOWN}/test`],
    ['POST', '/api/admin/preview'],
    ['GET', '/api/admin/metrics'],
    ['POST', '/api/admin/metrics'],
    ['PATCH', `/api/admin/metrics/${UNKNOWN}`],
    ['DELETE', `/api/admin/metrics/${UNKNOWN}`],
  ];

  it.each(routes)('%s %s is for admins only', async (method, path) => {
    const body = method === 'GET' || method === 'DELETE' ? undefined : {};
    expect(await call(member, method, path, body)).toMatchObject({ status: 403, json: { error: 'forbidden' } });
    expect(await call(null, method, path, body)).toMatchObject({ status: 401 });
  });

  it('lets no member change anything', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id);
    tool.hits.length = 0;
    expect((await preview(connection.id, config(), member)).status).toBe(403);
    expect((await call(member, 'DELETE', `/api/admin/connections/${connection.id}`)).status).toBe(403);
    expect((await call(member, 'DELETE', `/api/admin/metrics/${metric.id}`)).status).toBe(403);
    expect((await call(member, 'PATCH', `/api/admin/metrics/${metric.id}`, { name: 'x' })).status).toBe(403);
    expect(tool.hits).toEqual([]);
    expect(await listed(metric.id)).toMatchObject({ name: metric.name, archivedAt: null, pausedReason: null });
  });

  it('treats another organization’s ids like unknown ones', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id);
    const own = await connect({ token: TOKEN }, outsider);
    tool.hits.length = 0;

    const same = async (method: string, path: (id: string) => string, body?: unknown, id = connection.id) => {
      const [theirs, nobody] = [await call(outsider, method, path(id), body), await call(outsider, method, path(UNKNOWN), body)];
      expect([theirs.status, theirs.text], `${method} ${path(':id')}`).toEqual([nobody.status, nobody.text]);
      expect(theirs.status).toBe(404);
    };
    await same('PATCH', (id) => `/api/admin/connections/${id}`, { name: 'x' });
    await same('PATCH', (id) => `/api/admin/connections/${id}`, { credentials: { token: 'x' } });
    await same('DELETE', (id) => `/api/admin/connections/${id}`);
    await same('POST', (id) => `/api/admin/connections/${id}/test`, {});
    await same('PATCH', (id) => `/api/admin/metrics/${id}`, { name: 'x' }, metric.id);
    await same('DELETE', (id) => `/api/admin/metrics/${id}`, undefined, metric.id);
    expect((await call(admin, 'DELETE', '/api/admin/connections/not-a-uuid')).status).toBe(404);
    expect((await call(admin, 'DELETE', '/api/admin/metrics/not-a-uuid')).status).toBe(404);

    // ids in a body
    const theirs = await preview(connection.id, config(), outsider);
    const nobody = await preview(UNKNOWN, config(), outsider);
    expect([theirs.status, theirs.text]).toEqual([nobody.status, nobody.text]);
    expect(theirs.json.ok).not.toBe(true);
    const make = (connectionId: string) =>
      call(outsider, 'POST', '/api/admin/metrics', { ...input(connectionId), name: 'Theirs' });
    const [a, b] = [await make(connection.id), await make(UNKNOWN)];
    expect([a.status, a.text]).toEqual([b.status, b.text]);
    expect(a.status).toBeGreaterThanOrEqual(400);
    expect(a.status).toBeLessThan(500);
    const mine = await ok('POST', '/api/admin/metrics', input(own.id), outsider);
    const moved = await call(outsider, 'PATCH', `/api/admin/metrics/${mine.metric.id}`, { connectionId: connection.id });
    expect(moved.status).toBeGreaterThanOrEqual(400);
    expect(moved.status).toBeLessThan(500);
    expect((await source(mine.metric.id)).connection_id).toBe(own.id);
    expect(tool.hits).toEqual([]);

    const seen = await ok('GET', '/api/admin/connections', undefined, outsider);
    expect(seen.connections.map((c: { id: string }) => c.id)).not.toContain(connection.id);
    const metrics = await ok('GET', '/api/admin/metrics', undefined, outsider);
    expect(metrics.metrics.map((m: { id: string }) => m.id)).not.toContain(metric.id);
    expect(await listed(metric.id)).toMatchObject({ name: metric.name, archivedAt: null });
  });
});

describe('connections', () => {
  it('lists the connectors', async () => {
    const { connectors: list } = await ok('GET', '/api/admin/connectors');
    expect(list.map((c: { kind: string }) => c.kind)).toContain('generic');
    const grains = Object.fromEntries(list.map((c: { kind: string; grains: string[] }) => [c.kind, c.grains]));
    expect(grains).toMatchObject({ generic: ['instant', 'day', 'week'], ga4: ['day'] }); // R107
  });

  it('stores credentials encrypted, shows them masked and audits', async () => {
    const before = (await auditRows()).length;
    const connection = await connect({ token: TOKEN, other: NEXT_TOKEN });
    expect(connection.fields).toEqual(
      expect.arrayContaining([
        { key: 'token', masked: '••••' },
        { key: 'other', masked: '••••' },
      ]),
    );
    expect(connection.fields).toHaveLength(2);
    const all = await ok('GET', '/api/admin/connections');
    expect(JSON.stringify([connection, all])).not.toContain(TOKEN);
    const [row] = await rows(`SELECT credentials_encrypted FROM connections WHERE id = '${connection.id}'`);
    expect(row.credentials_encrypted.toString('latin1')).not.toContain(TOKEN);
    const audit = await auditRows();
    expect(audit.length).toBeGreaterThan(before);
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
  });

  it('refuses an unknown kind or bad credentials, without saying what was sent', async () => {
    for (const body of [
      { kind: 'nothing', name: 'x', credentials: { token: TOKEN } },
      { kind: 'generic', name: 'x', credentials: { 'bad name!': TOKEN } },
      { kind: 'generic', name: 'x', credentials: { token: '' } },
    ]) {
      const res = await call(admin, 'POST', '/api/admin/connections', body);
      expect(res).toMatchObject({ status: 400, json: { error: 'invalid' } });
      expect(res.text).not.toContain(TOKEN);
    }
  });

  it('refuses more than 10 secrets, on create and on edit, and says so (R85)', async () => {
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`s${i}`, TOKEN]));
    const refused = { status: 400, json: { error: 'invalid', message: expect.stringContaining('at most 10 secrets') } };
    const body = { kind: 'generic', name: 'Invented tool', credentials: many };
    expect(await call(admin, 'POST', '/api/admin/connections', body)).toMatchObject(refused);
    const connection = await connect();
    expect(await call(admin, 'PATCH', `/api/admin/connections/${connection.id}`, { credentials: many })).toMatchObject(refused);
  });

  it('re-tests when credentials are replaced, and uses the new ones', async () => {
    const connection = await connect({ token: TOKEN, old: 'x' });
    await rows(`UPDATE connections SET status = 'failing', status_reason = 'broken' WHERE id = '${connection.id}'`);
    const renamed = await ok('PATCH', `/api/admin/connections/${connection.id}`, { name: 'Renamed' });
    expect(renamed.connection.name).toBe('Renamed');
    expect(renamed.connection.fields).toHaveLength(2);
    const { connection: after } = await ok('PATCH', `/api/admin/connections/${connection.id}`, {
      credentials: { token: NEXT_TOKEN },
    });
    expect(after).toMatchObject({ status: 'connected', statusReason: null, fields: [{ key: 'token', masked: '••••' }] });
    expect((await preview(connection.id)).json.ok).toBe(true);
    expect(tool.hits.at(-1)!.headers.authorization).toBe(`Bearer ${NEXT_TOKEN}`);
  });

  it('records a failed test without the secret, and lists only secret fields', async () => {
    const fake = fakeConnector();
    try {
      const credentials = { account: 'invented', apiKey: TOKEN };
      fake.state.mode = 'refuse';
      const { connection } = await ok('POST', '/api/admin/connections', { kind: 'fake', name: 'Fake', credentials });
      expect(connection.fields).toEqual([{ key: 'apiKey', masked: '••••' }]);
      const id = connection.id;
      for (const mode of ['refuse', 'throw'] as const) {
        fake.state.mode = mode;
        const result = await ok('POST', `/api/admin/connections/${id}/test`, {});
        expect(result.ok).toBe(false);
        expect(result.reason).not.toContain(TOKEN);
        const stored = (await ok('GET', '/api/admin/connections')).connections.find((c: { id: string }) => c.id === id);
        expect(stored.status).toBe('failing');
        if (mode === 'refuse') {
          expect(result.reason).toContain('•••');
          expect(stored.statusReason).toContain('•••');
        }
        expect(JSON.stringify(stored)).not.toContain(TOKEN);
      }
      const shown = await preview(id);
      expect(shown.json.ok).toBe(false);
      expect(shown.text).not.toContain(TOKEN);

      fake.state.mode = 'ok';
      fake.tested.length = 0;
      const patched = await ok('PATCH', `/api/admin/connections/${id}`, {
        credentials: { account: 'invented', apiKey: NEXT_TOKEN },
      });
      expect(fake.tested).toEqual([{ account: 'invented', apiKey: NEXT_TOKEN }]);
      expect(patched.connection).toMatchObject({ status: 'connected', statusReason: null });
      expect(await ok('POST', `/api/admin/connections/${id}/test`, {})).toEqual({ ok: true });
      await ok('DELETE', `/api/admin/connections/${id}`);
    } finally {
      fake.remove();
    }
  });

  it('pauses the metrics of a removed connection', async () => {
    const connection = await connect();
    const kept = await connect();
    const metrics = [await createMetric(connection.id), await createMetric(connection.id)];
    const other = await createMetric(kept.id);
    const before = (await auditRows()).length;
    await ok('DELETE', `/api/admin/connections/${connection.id}`);
    for (const metric of metrics) {
      expect(await listed(metric.id)).toMatchObject({ pausedReason: 'Paused: connection removed', archivedAt: null });
      expect((await source(metric.id)).next_run_at).toBeNull();
    }
    expect((await source(other.id)).next_run_at).not.toBeNull();
    const [row] = await rows(`SELECT status, credentials_encrypted FROM connections WHERE id = '${connection.id}'`);
    expect(row).toEqual({ status: 'removed', credentials_encrypted: null });
    expect((await auditRows()).length).toBeGreaterThan(before);

    // and it cannot be used again
    tool.hits.length = 0;
    const patched = await call(admin, 'PATCH', `/api/admin/connections/${connection.id}`, { credentials: { token: TOKEN } });
    expect(patched.status).toBeGreaterThanOrEqual(400);
    expect(patched.status).toBeLessThan(500);
    expect((await preview(connection.id)).json.ok).not.toBe(true);
    const made = await call(admin, 'POST', '/api/admin/metrics', input(connection.id));
    expect(made.status).toBeGreaterThanOrEqual(400);
    expect(made.status).toBeLessThan(500);
    expect(tool.hits).toEqual([]);
  });
});

describe('preview', () => {
  it('returns the parsed value, stores nothing and is audited without the value', async () => {
    const connection = await connect();
    const count = async () => (await rows('SELECT count(*)::int AS n FROM datapoints'))[0].n;
    const points = await count();
    const audited = (await auditRows()).length;
    const res = await preview(connection.id);
    expect(res.json).toMatchObject({ ok: true, points: [{ value: VALUE }] });
    expect(JSON.stringify({ ...res.json, sample: null })).not.toContain(BODY);
    expect(tool.hits[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(await count()).toBe(points);
    const audit = await auditRows();
    expect(audit.length).toBeGreaterThan(audited);
    expect(audit.at(-1)!.actor_person_id).toBe(ids.priya);
    expect(JSON.stringify(audit)).not.toContain(String(VALUE));
    expect(JSON.stringify(await rows('SELECT * FROM metric_sources'))).not.toContain(String(VALUE));
  });

  it('says why it failed, never quoting the response or a secret', async () => {
    const connection = await connect();
    const missing = await preview(connection.id, config('/n', { valuePath: 'data.absent' }));
    expect(missing.json).toMatchObject({ ok: false, reason: expect.stringContaining('No number at "data.absent"') });
    for (const path of ['/fail', '/text', '/echo', '/inside']) {
      const res = await preview(connection.id, config(path));
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(false);
      expect(res.json.reason).not.toContain(BODY.slice(0, 6));
      expect(res.json.reason).not.toContain(TOKEN);
      expect(res.json.reason).not.toMatch(/Unexpected|is not valid JSON/);
    }
  });

  it('returns the start of the reply, masked before it is cut, and keeps it nowhere (R63)', async () => {
    const odd = 'edge secret/"quoted"+\\91ac';
    const connection = await connect({ token: odd });
    for (let shift = 0; shift < 2; shift++) {
      const { json } = await preview(connection.id, config('/edge'));
      expect(json.ok).toBe(false);
      expect(json.sample).toHaveLength(4000);
      expect(json.sample.slice(3990)).toContain('•••');
      expect(json.sample).not.toContain('edge');
    }
    const good = await preview((await connect()).id);
    expect(good.json).toMatchObject({ ok: true, sample: expect.stringContaining(BODY) });
    // no reply came
    const none = await preview(connection.id, config('/n', { url: 'http://10.0.0.5/n' }));
    expect(none.json.sample).toBeNull();
    const kept = JSON.stringify([await auditRows(), await rows('SELECT * FROM connections')]) + logged;
    expect(kept).not.toContain(BODY);
    expect(kept).not.toContain('xxxxxxxx');
  });

  it('gives no sample for another connector (R63)', async () => {
    const fake = fakeConnector();
    try {
      const credentials = { account: 'invented', apiKey: TOKEN };
      const { connection } = await ok('POST', '/api/admin/connections', { kind: 'fake', name: 'Fake', credentials });
      expect((await preview(connection.id)).json).toMatchObject({ ok: false, sample: null });
      await ok('DELETE', `/api/admin/connections/${connection.id}`);
    } finally {
      fake.remove();
    }
  });

  it('refuses a private address', async () => {
    const connection = await connect();
    const res = await preview(connection.id, config('/n', { url: 'http://10.0.0.5/n' }));
    expect(res.json.ok).toBe(false);
  });

  it('keeps a secret that cannot be sent as a header out of the reason', async () => {
    const connection = await connect({ token: `${TOKEN}\nsecond-line-Ω` });
    const res = await preview(connection.id);
    expect(res.json.ok).toBe(false);
    expect(res.text).not.toContain(TOKEN);
    expect(res.text).not.toContain('second-line');
  });

  it('refuses a config of another connector', async () => {
    const connection = await connect();
    expect(await preview(connection.id, { measure: 'dau' })).toMatchObject({ status: 400 });
    const made = await call(admin, 'POST', '/api/admin/metrics', input(connection.id, { config: { measure: 'dau' } }));
    expect(made.status).toBe(400);
  });
});

const owns = async (metricId: string) =>
  (await rows(`SELECT person_id FROM grants WHERE metric_id = '${metricId}' AND who_kind = 'person' AND level = 3`))
    .map((r) => r.person_id)
    .sort();
const defaultRules = (metricId: string) =>
  rows(`SELECT id, kind, threshold, stale_minutes FROM rules WHERE metric_id = '${metricId}' AND person_id IS NULL`);
const above = (threshold: number) => ({ kind: 'threshold', op: '>', threshold, forMinutes: 0 });
const stale = { kind: 'stale', staleMinutes: 60 };

describe('metrics', () => {
  it('creates a metric with labels, owners and default rules, and audits it', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, {
      description: 'Invented',
      labelIds: [ids.financeLabel],
      ownerIds: [ids.eng, ids.priya],
      rules: [above(5), stale],
    });
    expect(metric).toMatchObject({
      description: 'Invented',
      connectionId: connection.id,
      cadenceSeconds: 300,
      config: config(),
      archivedAt: null,
      pausedReason: null,
      lastSuccessAt: null,
      lastError: null,
      labels: [{ id: ids.financeLabel, restricted: true }],
    });
    expect([...metric.ownerIds].sort()).toEqual([ids.eng, ids.priya].sort());
    expect(await owns(metric.id)).toEqual([ids.eng, ids.priya].sort());
    expect(metric.rules.map((r: { kind: string }) => r.kind).sort()).toEqual(['stale', 'threshold']);
    expect(metric.rules.every((r: { personal: boolean }) => !r.personal)).toBe(true);
    expect((await source(metric.id)).next_run_at).not.toBeNull();
    const audit = (await auditRows()).filter((a) => `${a.target} ${a.detail}`.includes(metric.id));
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((a) => a.actor_person_id === ids.priya)).toBe(true);
    expect(audit.some((a) => JSON.parse(a.detail).self_grant === true || a.detail.includes('"self_grant": true'))).toBe(true);
    expect(await listed(metric.id)).toEqual(metric);
  });

  it.each([
    ['an unknown owner', () => ({ ownerIds: [UNKNOWN] })],
    ['another organization’s owner', () => ({ ownerIds: [ids.outsider] })],
    ['an unknown label', () => ({ labelIds: [UNKNOWN] })],
    ['another organization’s label', () => ({ labelIds: [ids.otherLabel] })],
  ])('saves nothing when there is %s', async (_, over) => {
    const connection = await connect();
    const counts = () =>
      rows(`SELECT (SELECT count(*) FROM metrics)::int AS m, (SELECT count(*) FROM metric_sources)::int AS s,
        (SELECT count(*) FROM grants)::int AS g, (SELECT count(*) FROM rules)::int AS r`);
    const before = await counts();
    const res = await call(admin, 'POST', '/api/admin/metrics', input(connection.id, { rules: [stale], ...over() }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(await counts()).toEqual(before);
  });

  it('changes nothing that a PATCH leaves out', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, {
      description: 'Invented',
      synonyms: ['thing'],
      labelIds: [ids.teamLabel],
      ownerIds: [ids.eng],
      rules: [above(5)],
    });
    const { metric: after } = await ok('PATCH', `/api/admin/metrics/${metric.id}`, { name: 'New name' });
    expect(after).toEqual({ ...metric, name: 'New name' });
  });

  it('changes labels, config and cadence when given', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, { labelIds: [ids.teamLabel] });
    const changed = { labelIds: [ids.companyLabel], config: config('/n', { combine: 'last' }), cadenceSeconds: 900 };
    const { metric: after } = await ok('PATCH', `/api/admin/metrics/${metric.id}`, changed);
    expect(after).toMatchObject({ config: changed.config, cadenceSeconds: 900, labels: [{ id: ids.companyLabel }] });
    expect(after.labels).toHaveLength(1);
  });

  it('adds and removes only direct personal Own grants', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, { labelIds: [ids.teamLabel], ownerIds: [ids.eng, ids.pm] });
    await rows(`INSERT INTO grants (org_id, who_kind, group_id, metric_id, level, granted_by)
      VALUES ('${ids.org}', 'group', '${ids.product}', '${metric.id}', 3, '${ids.priya}')`);
    await rows(`INSERT INTO grants (org_id, who_kind, person_id, metric_id, level, granted_by)
      VALUES ('${ids.org}', 'person', '${ids.junior}', '${metric.id}', 1, '${ids.priya}')`);
    const others = () =>
      rows(`SELECT id FROM grants WHERE NOT (who_kind = 'person' AND level = 3 AND metric_id = '${metric.id}') ORDER BY id`);
    const before = await others();
    const audited = (await auditRows()).length;

    // the group's people are not listed as owners (R35)
    expect([...(await listed(metric.id)).ownerIds].sort()).toEqual([ids.eng, ids.pm].sort());
    const { metric: after } = await ok('PATCH', `/api/admin/metrics/${metric.id}`, { ownerIds: [ids.pm, ids.rev] });
    expect([...after.ownerIds].sort()).toEqual([ids.pm, ids.rev].sort());
    expect(await owns(metric.id)).toEqual([ids.pm, ids.rev].sort());
    expect(await others()).toEqual(before);
    expect((await auditRows()).length).toBeGreaterThan(audited);

    await ok('PATCH', `/api/admin/metrics/${metric.id}`, { ownerIds: [] });
    expect(await owns(metric.id)).toEqual([]);
    expect(await others()).toEqual(before);
  });

  it('keeps the last owner, and audits each owner as Access does (R99)', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, { ownerIds: [ids.eng, ids.priya] });
    const grants = async () =>
      (await rows(`SELECT action, detail FROM audit_log WHERE action LIKE 'grant.%' AND detail->'what'->>'metricId' = '${metric.id}'
        ORDER BY action, detail->>'whoName'`)).map((r) => [r.action, r.detail]);
    const names = await rows(`SELECT id, coalesce(name, email) AS name FROM persons WHERE id IN ('${ids.eng}', '${ids.priya}') ORDER BY 2`);
    const entry = (p: { id: string; name: string }) => ({
      name: metric.name, whoName: p.name, who: { kind: 'person', personId: p.id }, what: { metricId: metric.id }, level: 3,
    });
    const made = names.map((p) => ['grant.add', { ...entry(p), ...(p.id === ids.priya && { self_grant: true }) }]);
    expect(await grants()).toEqual(made);

    const res = await call(admin, 'PATCH', `/api/admin/metrics/${metric.id}`, { name: 'Not saved', ownerIds: [] });
    expect(res).toMatchObject({ status: 409, json: { error: 'conflict', message: 'A metric needs at least one owner' } });
    expect((await listed(metric.id)).ownerIds).toHaveLength(2);
    expect(await grants()).toEqual(made);

    await ok('PATCH', `/api/admin/metrics/${metric.id}`, { ownerIds: [ids.priya] });
    expect(await grants()).toEqual([...made, ['grant.remove', entry(names.find((p) => p.id === ids.eng)!)]]);
    // One that never had an owner may stay without.
    const none = await createMetric(connection.id);
    await ok('PATCH', `/api/admin/metrics/${none.id}`, { ownerIds: [] });
  });

  it('waits at most 3 seconds for a metric that is being changed', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id);
    const held = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const holder = t.db.asOrg(ids.org, async (tx) => {
      await tx.query('SELECT FROM metrics WHERE id = $1 FOR UPDATE', [metric.id]);
      locked.resolve();
      await held.promise;
    });
    await locked.promise;
    setTimeout(held.resolve, 6000);
    const res = await call(admin, 'PATCH', `/api/admin/metrics/${metric.id}`, { name: 'Late' });
    held.resolve();
    await holder;
    expect(res).toMatchObject({ status: 409, json: { error: 'conflict', message: expect.stringContaining('try again') } });
  });

  it('updates, creates and deletes default rules, keeping alerts and personal rules', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, { rules: [above(5), stale] });
    const kept = metric.rules.find((r: { kind: string }) => r.kind === 'threshold').id;
    const dropped = metric.rules.find((r: { kind: string }) => r.kind === 'stale').id;
    await rows(`INSERT INTO alerts (org_id, rule_id, state, value) VALUES ('${ids.org}', '${kept}', 'firing', 6)`);
    const [mine] = await rows(`INSERT INTO rules (org_id, metric_id, person_id, kind, stale_minutes)
      VALUES ('${ids.org}', '${metric.id}', '${ids.rev}', 'stale', 5) RETURNING id`);

    const { metric: after } = await ok('PATCH', `/api/admin/metrics/${metric.id}`, {
      rules: [{ id: kept, ...above(9) }, { kind: 'stale', staleMinutes: 120 }],
    });
    expect(after.rules).toHaveLength(2);
    expect(after.rules).toContainEqual({ id: kept, ...above(9), personal: false });
    const now = await defaultRules(metric.id);
    expect(now.map((r) => r.id)).not.toContain(dropped);
    expect(now.map((r) => r.stale_minutes)).toContain(120);
    expect(await rows(`SELECT 1 FROM alerts WHERE rule_id = '${kept}'`)).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM rules WHERE id = '${mine.id}'`)).toHaveLength(1);

    // an id that is not a default rule of this metric
    const elsewhere = (await createMetric(connection.id, { rules: [stale] })).rules[0].id;
    for (const id of [UNKNOWN, mine.id, elsewhere, ids.otherRule]) {
      const res = await call(admin, 'PATCH', `/api/admin/metrics/${metric.id}`, {
        name: 'Not saved',
        rules: [{ id, ...stale }],
      });
      expect(res).toMatchObject({ status: 404, json: { error: 'not_found' } });
    }
    expect(await defaultRules(metric.id)).toEqual(now);
    expect((await listed(metric.id)).name).toBe(metric.name);

    await ok('PATCH', `/api/admin/metrics/${metric.id}`, { rules: [] });
    expect(await defaultRules(metric.id)).toEqual([]);
    expect(await rows(`SELECT 1 FROM rules WHERE id = '${mine.id}'`)).toHaveLength(1);
  });

  // R57: a day or week total is judged once, when finished, so "for N minutes" means nothing there.
  it.each(['day', 'week'])('refuses for_minutes on a %s metric', async (grain) => {
    const connection = await connect();
    const waiting = { ...above(5), forMinutes: 10 };
    const count = async () => (await rows('SELECT count(*)::int AS n FROM metrics'))[0].n;
    const before = await count();
    const made = await call(admin, 'POST', '/api/admin/metrics', input(connection.id, { ...forGrain(grain), rules: [waiting] }));
    expect(made).toMatchObject({ status: 400, json: { error: 'invalid' } });
    expect(await count()).toBe(before);

    const metric = await createMetric(connection.id, { ...forGrain(grain), rules: [above(5)] });
    const rules = await defaultRules(metric.id);
    for (const change of [[waiting], [{ id: metric.rules[0].id, ...waiting }]]) {
      const res = await call(admin, 'PATCH', `/api/admin/metrics/${metric.id}`, { name: 'Not saved', rules: change });
      expect(res).toMatchObject({ status: 400, json: { error: 'invalid' } });
    }
    expect(await defaultRules(metric.id)).toEqual(rules);
    expect((await listed(metric.id)).name).toBe(metric.name);

    // also when the same request is what makes it a day or week metric
    const instant = await createMetric(connection.id, { config: forGrain(grain).config });
    const res = await call(admin, 'PATCH', `/api/admin/metrics/${instant.id}`, { grain, rules: [waiting] });
    expect(res).toMatchObject({ status: 400, json: { error: 'invalid' } });
    expect(await defaultRules(instant.id)).toEqual([]);
  });

  it.each(['day', 'week'])('refuses a change to %s while a rule that waits would remain', async (grain) => {
    const connection = await connect();
    const waiting = { ...above(5), forMinutes: 10 };
    const refused = { status: 400, json: { error: 'invalid' } };
    const patch = (id: string, body: object) => call(admin, 'PATCH', `/api/admin/metrics/${id}`, body);

    const metric = await createMetric(connection.id, { config: forGrain(grain).config, rules: [waiting] });
    expect(await patch(metric.id, { grain })).toMatchObject(refused);
    expect((await listed(metric.id)).grain).toBe('instant');
    // replacing the default rules in the same request removes the obstacle
    expect((await patch(metric.id, { grain, timeZone: 'UTC', rules: [above(5)] })).status).toBe(200);

    // somebody's personal rule stops waiting, and the admin is not told it exists (R77)
    const personal = await createMetric(connection.id, { config: forGrain(grain).config });
    await rows(`INSERT INTO rules (org_id, metric_id, person_id, kind, op, threshold, for_minutes)
      VALUES ('${ids.org}', '${personal.id}', '${ids.rev}', 'threshold', '>', 1, 5)`);
    const done = await patch(personal.id, { grain, timeZone: 'UTC', rules: [] });
    expect(done).toMatchObject({ status: 200, json: { metric: { grain, rules: [] } } });
    const theirs = await rows(`SELECT for_minutes FROM rules WHERE metric_id = '${personal.id}' AND person_id = '${ids.rev}'`);
    expect(theirs).toEqual([{ for_minutes: 0 }]);
    const said = (await auditRows()).filter((a) => a.target === personal.id).map((a) => a.detail);
    expect(said.join()).not.toMatch(/minutes|personal/i);
  });

  it('allows for_minutes on an instant metric', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, { rules: [{ ...above(5), forMinutes: 10 }] });
    expect(metric.rules).toMatchObject([{ forMinutes: 10 }]);
  });

  it('archives a deleted metric and never restarts it (R39, R55)', async () => {
    const connection = await connect();
    const metric = await createMetric(connection.id, { labelIds: [ids.teamLabel] });
    await rows(`INSERT INTO datapoints (org_id, metric_id, ts, value) VALUES ('${ids.org}', '${metric.id}', now(), 1)`);
    const audited = (await auditRows()).length;
    await ok('DELETE', `/api/admin/metrics/${metric.id}`);
    expect((await source(metric.id)).next_run_at).toBeNull();
    const archived = await listed(metric.id);
    expect(archived.archivedAt).not.toBeNull();
    expect(archived).toMatchObject({ slug: metric.slug, labels: [{ id: ids.teamLabel }] });
    expect(await rows(`SELECT 1 FROM datapoints WHERE metric_id = '${metric.id}'`)).toHaveLength(1);
    expect((await auditRows()).length).toBeGreaterThan(audited);

    const second = await connect();
    for (const change of [{ name: 'Renamed' }, { cadenceSeconds: 60 }, { config: config() }, { connectionId: second.id }]) {
      const res = await call(admin, 'PATCH', `/api/admin/metrics/${metric.id}`, change);
      expect(res.status).toBeLessThan(500);
      expect((await source(metric.id)).next_run_at).toBeNull();
    }
    expect(await listed(metric.id)).toMatchObject({ slug: metric.slug, archivedAt: archived.archivedAt });

    // its name is still free to ask for: a new metric, or a readable conflict
    const again = await call(admin, 'POST', '/api/admin/metrics', input(connection.id, { name: metric.name }));
    expect([200, 409]).toContain(again.status);
  });
});

describe('day and week metrics need a timestamp path (R67)', () => {
  const refused = { status: 400, json: { error: 'invalid', message: expect.stringContaining('moment-by-moment') } };

  it.each(['day', 'week'])('on create, preview and edit of a %s metric', async (grain) => {
    const connection = await connect();
    expect(await call(admin, 'POST', '/api/admin/metrics', input(connection.id, { grain }))).toMatchObject(refused);
    const body = { connectionId: connection.id, config: config(), grain, rollup: 'last' };
    expect(await call(admin, 'POST', '/api/admin/preview', body)).toMatchObject(refused);
    expect(tool.hits).toEqual([]);

    const instant = await createMetric(connection.id);
    const onlyGrain = await call(admin, 'PATCH', `/api/admin/metrics/${instant.id}`, { grain });
    expect(onlyGrain).toMatchObject(refused);
    const metric = await createMetric(connection.id, forGrain(grain));
    const onlyConfig = await call(admin, 'PATCH', `/api/admin/metrics/${metric.id}`, { config: config() });
    expect(onlyConfig).toMatchObject(refused);
    expect(await listed(instant.id)).toEqual(instant);
    expect(await listed(metric.id)).toEqual(metric);
  });
});

describe('a metric sent again after a lost answer', () => {
  it('is not added twice, also when both are on their way', async () => {
    const connection = await connect();
    const body = input(connection.id, { requestId: randomUUID() });
    const replies = await Promise.all([1, 2].map(() => call(admin, 'POST', '/api/admin/metrics', body)));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    const again = await call(admin, 'POST', '/api/admin/metrics', { ...body, name: 'Changed since' });
    expect(again).toMatchObject({ status: 409, json: { error: 'conflict', message: expect.stringContaining('was added the first time') } });
    const names = (await ok('GET', '/api/admin/metrics')).metrics.map((m: { name: string }) => m.name);
    expect(names.filter((n: string) => n === body.name || n === 'Changed since')).toEqual([body.name]);
  });

  it('is added again from a new form, or after a refusal', async () => {
    const connection = await connect();
    const body = input(connection.id, { requestId: randomUUID() });
    expect((await call(admin, 'POST', '/api/admin/metrics', { ...body, cadenceSeconds: 61, grain: 'day' })).status).toBe(400);
    await ok('POST', '/api/admin/metrics', body);
    await ok('POST', '/api/admin/metrics', { ...body, requestId: randomUUID() });
  });
});

describe('audit (R58)', () => {
  it('uses the listed actions, each with the name at the time', async () => {
    const connection = await connect();
    await ok('PATCH', `/api/admin/connections/${connection.id}`, { credentials: { token: TOKEN } });
    await preview(connection.id);
    const metric = await createMetric(connection.id);
    await ok('PATCH', `/api/admin/metrics/${metric.id}`, { name: 'Audited' });
    await ok('DELETE', `/api/admin/metrics/${metric.id}`);
    await ok('DELETE', `/api/admin/connections/${connection.id}`);
    const entries = (await auditRows()).filter((a) => a.target === connection.id || a.target === metric.id);
    expect(entries.map((a) => [a.action, JSON.parse(a.detail).name]).sort()).toEqual(
      [
        ['connection.create', 'Invented tool'],
        ['connection.update', 'Invented tool'],
        ['metric.preview', 'Invented tool'],
        ['metric.create', metric.name],
        ['metric.update', 'Audited'],
        ['metric.archive', 'Audited'],
        ['connection.remove', 'Invented tool'],
      ].sort(),
    );
  });
});

describe('fetch source', () => {
  const window = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T10:15:42Z') };
  const fetchSource = () => createFetchSource(testApp({ db: t.db, env: env() }).deps);
  const saved = async (path: string) => {
    const connection = await connect();
    const metric = await createMetric(connection.id, { config: config(path) });
    return { connection, id: (await source(metric.id)).id as string };
  };

  it('fetches a saved source with its secret', async () => {
    const { id } = await saved('/n');
    expect(await fetchSource()(ids.org, id, window)).toEqual([{ ts: new Date('2026-12-02T10:15:00Z'), value: VALUE }]);
    expect(tool.hits.at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('refuses a source of another organization, an unknown one and a removed connection', async () => {
    const { connection, id } = await saved('/n');
    await expect(fetchSource()(ids.otherOrg, id, window)).rejects.toThrow();
    await expect(fetchSource()(ids.org, UNKNOWN, window)).rejects.toThrow();
    await ok('DELETE', `/api/admin/connections/${connection.id}`);
    await expect(fetchSource()(ids.org, id, window)).rejects.toThrow();
    expect(tool.hits).toEqual([]);
  });

  const failure = (id: string): Promise<Error> =>
    fetchSource()(ids.org, id, window).then(
      () => {
        throw new Error('the fetch succeeded');
      },
      (e: Error) => e,
    );

  // R57: the SourceError reason is shown to owners, so it must say something and be safe.
  it.each([
    ['/fail', '500'],
    ['/text', ''],
    ['/echo', 'No number at "data.total"'],
  ])('throws a SourceError on %s', async (path, says) => {
    const { id } = await saved(path);
    const error = await failure(id);
    expect(error).toBeInstanceOf(SourceError);
    const { reason } = error as SourceError;
    expect(reason).toContain(says);
    expect(reason).not.toBe('');
    expect(reason).not.toContain(TOKEN);
    expect(reason).not.toContain(BODY.slice(0, 6));
    expect(reason).not.toMatch(/Unexpected|is not valid JSON/);
  });

  it('passes on a connector’s SourceError, masked, and never promotes another error to one (R57)', async () => {
    const fake = fakeConnector();
    try {
      const credentials = { account: 'invented', apiKey: TOKEN };
      const { connection } = await ok('POST', '/api/admin/connections', { kind: 'fake', name: 'Fake', credentials });
      const metric = await createMetric(connection.id);
      const id = (await source(metric.id)).id as string;

      fake.state.fetchError = () => new SourceError('permission denied');
      expect(await failure(id)).toMatchObject({ reason: 'permission denied' });
      expect(await failure(id)).toBeInstanceOf(SourceError);

      fake.state.fetchError = (apiKey) => new SourceError(`rejected ${apiKey}`);
      const masked = (await failure(id)) as SourceError;
      expect(masked).toBeInstanceOf(SourceError);
      expect(`${masked.reason} ${masked.message} ${masked.stack}`).not.toContain(TOKEN);
      expect(masked.reason).toContain('•••');

      fake.state.fetchError = (apiKey) => new Error(`parser said ${BODY} for ${apiKey}`);
      const other = await failure(id);
      expect(other).not.toBeInstanceOf(SourceError);
      expect(`${other.message} ${other.stack}`).not.toContain(TOKEN);
      await ok('DELETE', `/api/admin/connections/${connection.id}`);
    } finally {
      fake.remove();
    }
  });

  it('fails on a redirect inside, with a message safe to store', async () => {
    const { id } = await saved('/inside');
    const error = await failure(id);
    expect(error.message).not.toBe('the fetch succeeded');
    const everything = `${error.message}\n${error.stack}\n${String(error.cause ?? '')}`;
    expect(everything).not.toContain(TOKEN);
    expect(error.message).not.toContain(BODY.slice(0, 6));
    expect(error.message).not.toMatch(/Unexpected|is not valid JSON/);
  });
});

// Last in the file: it looks at everything the tests above produced.
it('never logged or returned a secret or a response body', () => {
  for (const text of [logged, answered]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(NEXT_TOKEN);
  }
  // A preview's sample is meant to show the reply (R63); nothing else may.
  expect(logged).not.toContain(BODY);
  expect(answered.replace(/"sample":"(\\.|[^"\\])*"/g, '')).not.toContain(BODY);
});
