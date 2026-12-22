import { SourceError } from '../../src/contracts/connector.ts';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { audit, Forbidden, NotFound, requireAdmin, requireLevel } from '../../src/contracts/access.ts';
import { api, auditAction, pathId } from '../../src/contracts/api.ts';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { createApp } from '../../src/server/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { seedPersonas, type Personas } from '../helpers/seed.ts';

let t: TestDb;
let p: Personas;
beforeAll(async () => {
  t = await createTestDb();
  p = await seedPersonas(t.db);
});
afterAll(() => t?.drop());

describe('requireLevel', () => {
  const need = (person: string, metric: string, min: 0 | 1 | 2 | 3) =>
    t.db.asOrg(p.org, (tx) => requireLevel(tx, person, metric, min));

  it('passes at or above the level asked for', async () => {
    await expect(need(p.junior, p.latency, 1)).resolves.toBeUndefined();
    await expect(need(p.rev, p.mrr, 3)).resolves.toBeUndefined();
    await expect(need(p.rev, p.mrr, 1)).resolves.toBeUndefined();
  });

  it('throws Forbidden when the metric is visible but the level too low', async () => {
    await expect(need(p.junior, p.latency, 2)).rejects.toBeInstanceOf(Forbidden);
    await expect(need(p.junior, p.signups, 3)).rejects.toBeInstanceOf(Forbidden);
  });

  it.each([1, 3] as const)('throws NotFound at level 0, whatever level %d is asked for', async (min) => {
    await expect(need(p.junior, p.mrr, min)).rejects.toBeInstanceOf(NotFound);
    await expect(need(p.priya, p.mrr, min)).rejects.toBeInstanceOf(NotFound);
    await expect(need(p.outsider, p.signups, min)).rejects.toBeInstanceOf(NotFound);
    await expect(need(p.junior, p.otherMetric, min)).rejects.toBeInstanceOf(NotFound);
    await expect(need(p.junior, randomUUID(), min)).rejects.toBeInstanceOf(NotFound);
  });

  it('works for the signed-in person in asPerson too', async () => {
    await expect(t.db.asPerson(p.junior, (tx) => requireLevel(tx, p.junior, p.latency, 1))).resolves.toBeUndefined();
    await expect(t.db.asPerson(p.junior, (tx) => requireLevel(tx, p.junior, p.mrr, 1))).rejects.toBeInstanceOf(NotFound);
  });
});

describe('requireAdmin', () => {
  const check = (person: string) => t.db.asOrg(p.org, (tx) => requireAdmin(tx, person));

  it('passes an admin and throws Forbidden for everyone else', async () => {
    await expect(check(p.priya)).resolves.toBeUndefined();
    await expect(check(p.junior)).rejects.toBeInstanceOf(Forbidden);
    await expect(check(p.outsider)).rejects.toBeInstanceOf(Forbidden); // an admin, but elsewhere
    await expect(check(randomUUID())).rejects.toBeInstanceOf(Forbidden);
  });
});

describe('audit', () => {
  const rows = (action: string) =>
    t.db.asOrg(p.org, (tx) =>
      tx.query('SELECT org_id, actor_person_id, target, detail FROM audit_log WHERE action = $1', [action]),
    );

  it('writes the organization of the transaction by itself (R5)', async () => {
    await t.db.asOrg(p.org, (tx) => audit(tx, p.priya, 'group.create', 'thing', { level: 2 }));
    await t.db.asOrg(p.org, (tx) => audit(tx, p.priya, 'group.update', 'thing'));
    const base = { org_id: p.org, actor_person_id: p.priya, target: 'thing' };
    expect(await rows('group.create')).toEqual([{ ...base, detail: { level: 2 } }]);
    expect(await rows('group.update')).toEqual([{ ...base, detail: {} }]);
  });

  it('rolls back with its transaction', async () => {
    const attempt = t.db.asOrg(p.org, async (tx) => {
      await audit(tx, p.priya, 'group.delete', 'thing');
      throw new Error('undo');
    });
    await expect(attempt).rejects.toThrow('undo');
    expect(await rows('group.delete')).toEqual([]);
  });

  it('refuses an actor of another organization', async () => {
    await expect(t.db.asOrg(p.org, (tx) => audit(tx, p.outsider, 'label.create', 'thing'))).rejects.toThrow(/foreign key/);
  });
});

describe('error responses (R20)', () => {
  const app = () => {
    const a = createApp({ db: t.db, env: {}, mailer: {} } as unknown as AppDeps);
    a.get('/test/:id/:min', async (c) => {
      const min = Number(c.req.param('min')) as 1 | 3;
      await t.db.asOrg(p.org, (tx) => requireLevel(tx, p.junior, c.req.param('id'), min));
      return c.text('ok');
    });
    a.get('/thrown', () => {
      throw new NotFound();
    });
    return a;
  };
  const get = async (path: string) => {
    const res = await app().request(path);
    return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
  };

  it('answers the same 404 for hidden, other-organization and random ids', async () => {
    const hidden = await get(`/test/${p.mrr}/1`);
    expect(hidden.status).toBe(404);
    expect(hidden.body).not.toContain(p.mrr);
    expect(await get(`/test/${p.otherMetric}/1`)).toEqual(hidden);
    expect(await get(`/test/${randomUUID()}/1`)).toEqual(hidden);
    expect(await get('/thrown')).toEqual(hidden);
  });

  it('answers 403 with a fixed body when the level is too low', async () => {
    const low = await get(`/test/${p.latency}/3`);
    expect(low.status).toBe(403);
    expect(await get(`/test/${p.signups}/3`)).toEqual(low);
    expect(low.body).not.toContain(p.latency);
  });
});

const crud = (path: string, verbs = ['GET', 'POST', 'PATCH:id', 'DELETE:id']) =>
  verbs.map((v) => `${v.replace(':id', '')} ${path}${v.endsWith(':id') ? '/:id' : ''}`);

const ROUTES = [
  ...['signup', 'verify', 'login', 'logout', 'forgot', 'reset', 'accept-invite', 'switch-org'].map((r) => `POST /auth/${r}`),
  'POST /auth/invite',
  'GET /auth/options',
  'GET /auth/google',
  'GET /auth/google/callback',
  'POST /api/orgs',
  'GET /api/me',
  'PATCH /api/me/settings',
  'GET /api/me/access',
  'GET /api/admin/people/:id/access',
  ...crud('/api/admin/people'),
  ...crud('/api/admin/groups'),
  ...crud('/api/admin/grants', ['GET', 'POST', 'DELETE:id']),
  ...crud('/api/admin/labels'),
  'GET /api/admin/audit',
  'PATCH /api/admin/settings',
  'GET /api/admin/connectors',
  ...crud('/api/admin/connections'),
  'POST /api/admin/connections/:id/test',
  'POST /api/admin/preview',
  ...crud('/api/admin/metrics'),
  'GET /api/home',
  'GET /api/metrics',
  'GET /api/metrics/:id',
  'GET /api/metrics/:id/series',
  'PUT /api/metrics/:id/follow',
  'DELETE /api/metrics/:id/follow',
  'GET /api/metrics/:id/rules',
  'POST /api/metrics/:id/rules',
  'PATCH /api/metrics/:id/rules/:ruleId',
  'DELETE /api/metrics/:id/rules/:ruleId',
  'PATCH /api/metrics/:id',
  'GET /api/metrics/:id/owner-candidates',
  'PUT /api/metrics/:id/owners/:personId',
  'DELETE /api/metrics/:id/owners/:personId',
  'GET /slack/install',
  'GET /slack/oauth',
  'POST /slack/events',
  'POST /slack/commands',
  'POST /slack/interactions',
  'GET /api/admin/slack',
  'POST /api/ask',
  'GET /api/admin/ask-log',
];

describe('api schemas', () => {
  const schemas = api as unknown as Record<string, { request: z.ZodType; response: z.ZodType }>;

  it.each(ROUTES)('%s has a request and a response schema', (route) => {
    expect(schemas[route]?.request).toBeInstanceOf(z.ZodType);
    expect(schemas[route]?.response).toBeInstanceOf(z.ZodType);
  });

  const connection = {
    id: randomUUID(),
    kind: 'stripe',
    name: 'Stripe live',
    status: 'failing',
    statusReason: 'permission denied',
    createdAt: '2026-12-22T00:00:00.000Z',
    fields: [{ key: 'apiKey', masked: '••••' }],
  };
  const leak = 'sk_live_must_not_appear';
  const leaking = {
    ...connection,
    credentials: { apiKey: leak },
    credentials_encrypted: leak,
    credentialsEncrypted: leak,
    apiKey: leak,
  };

  it.each([
    ['GET /api/admin/connections', (c: object) => ({ connections: [c] })],
    ['POST /api/admin/connections', (c: object) => ({ connection: c })],
    ['PATCH /api/admin/connections/:id', (c: object) => ({ connection: c })],
  ])('%s cannot carry a credential value', (route, body) => {
    const { response } = schemas[route]!;
    expect(response.safeParse(body(connection)).data).toEqual(body(connection));
    expect(JSON.stringify(response.safeParse(body(leaking)).data ?? {})).not.toContain(leak);
  });

  it('takes only the mask for a stored secret (R21)', () => {
    const { response } = schemas['PATCH /api/admin/connections/:id']!;
    for (const field of [{ key: 'apiKey', masked: leak }, { key: 'apiKey', masked: '••••', value: leak }]) {
      expect(response.safeParse({ connection: { ...connection, fields: [field] } }).success).toBe(false);
    }
  });

  // No open object, record or unknown anywhere, and no field named like a secret.
  function assertClosed(node: unknown): void {
    const s = node as Record<string, any>;
    const keys = Object.keys(s).filter((k) => k !== '$schema' && k !== 'description');
    expect(keys, 'an unknown or any value lets a credential through').not.toEqual([]);
    if (s.type === 'object') expect(s.additionalProperties).toBe(false);
    for (const [name, child] of Object.entries(s.properties ?? {})) {
      expect(name).not.toMatch(/credential|secret|token|password|api_?key/i);
      assertClosed(child);
    }
    if (s.items) assertClosed(s.items);
    for (const child of [...(s.anyOf ?? []), ...(s.oneOf ?? []), ...(s.allOf ?? [])]) assertClosed(child);
  }

  it.each(ROUTES.filter((r) => r.includes('/api/admin/connections')))('%s has a closed response', (route) => {
    assertClosed(z.toJSONSchema(schemas[route]!.response, { io: 'output', unrepresentable: 'any' }));
  });
});

describe('passwords (R23)', () => {
  const accepts = (route: keyof typeof api, body: object) => api[route].request.safeParse(body).success;
  const token = 't';
  it.each([
    ['POST /auth/signup', { email: 'a@b.test', name: 'A' }],
    ['POST /auth/reset', { token }],
    ['POST /auth/accept-invite', { token }],
  ] as const)('%s needs 12 characters', (route, rest) => {
    expect(accepts(route, { ...rest, password: 'x'.repeat(11) })).toBe(false);
    expect(accepts(route, { ...rest, password: 'x'.repeat(12) })).toBe(true);
  });

  it('asks for the sign-up password when an email is verified (R52)', () => {
    expect(accepts('POST /auth/verify', { token: 'abc', password: 'x' })).toBe(true);
    expect(accepts('POST /auth/verify', { token: 'abc' })).toBe(false);
  });

  it('asks sign-in only for a non-empty one', () => {
    expect(accepts('POST /auth/login', { email: 'a@b.test', password: 'x' })).toBe(true);
    expect(accepts('POST /auth/login', { email: 'a@b.test', password: '' })).toBe(false);
  });
});

it('lists owner candidates without anything but who they are (R25)', () => {
  const { response } = api['GET /api/metrics/:id/owner-candidates'];
  const person = { id: randomUUID(), name: null, email: 'a@b.test' };
  expect(response.safeParse({ people: [person] }).success).toBe(true);
  expect(response.safeParse({ people: [{ ...person, isAdmin: true }] }).success).toBe(false);
});

describe('no response can carry a credential value', () => {
  // Every object closed and every value typed, on every route.
  function walk(node: any, names: string[]): void {
    expect(Object.keys(node).filter((k) => k !== '$schema' && k !== 'description')).not.toEqual([]);
    if (node.type === 'object') expect(node.additionalProperties).toBe(false);
    for (const [name, child] of Object.entries(node.properties ?? {})) {
      names.push(name);
      walk(child, names);
    }
    if (node.items) walk(node.items, names);
    for (const child of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) walk(child, names);
  }

  it.each(Object.keys(api) as (keyof typeof api)[])('%s', (route) => {
    const names: string[] = [];
    walk(z.toJSONSchema(api[route].response, { io: 'output' }), names);
    // The connector catalogue describes which fields to ask for; neither of these is a value.
    const described = route === 'GET /api/admin/connectors' ? ['credentialFields', 'secret'] : [];
    expect(names.filter((n) => /credential|secret|token|password|api_?key/i.test(n) && !described.includes(n))).toEqual([]);
  });
});

describe('admin metrics carry owners and rules (R31)', () => {
  const patch = api['PATCH /api/admin/metrics/:id'].request;

  it('takes optional owners and default rules in the PATCH', () => {
    const change = {
      ownerIds: [randomUUID()],
      rules: [
        { kind: 'threshold', op: '>', threshold: 5, forMinutes: 0 },
        { kind: 'stale', staleMinutes: 60 },
      ],
    };
    expect(patch.parse(change)).toEqual(change);
    expect(patch.parse({ ownerIds: [], rules: [] })).toEqual({ ownerIds: [], rules: [] });
    expect(patch.parse({})).toEqual({});
    expect(patch.safeParse({ ownerIds: ['nope'] }).success).toBe(false);
  });

  it.each(['GET /api/admin/metrics', 'POST /api/admin/metrics', 'PATCH /api/admin/metrics/:id'] as const)(
    '%s returns ownerIds',
    (route) => {
      const { properties } = JSON.parse(JSON.stringify(z.toJSONSchema(api[route].response, { io: 'output' })));
      const metric = route.startsWith('GET') ? properties.metrics.items : properties.metric;
      expect(metric.required).toContain('ownerIds');
    },
  );
});

it('says on /api/me whether Slack is linked (R31)', () => {
  const { response } = api['GET /api/me'];
  const me = { email: 'a@b.test', name: 'A', person: null, orgs: [] };
  expect(response.safeParse({ ...me, slackLinked: false }).success).toBe(true);
  expect(response.safeParse({ ...me, slackLinked: true }).success).toBe(true);
  expect(response.safeParse(me).success).toBe(false);
});

describe('value and change say their period (R33)', () => {
  const schema = (route: 'GET /api/home' | 'GET /api/metrics/:id') =>
    JSON.parse(JSON.stringify(z.toJSONSchema(api[route].response, { io: 'output' }))).properties;

  it('on Home and on the metric page', () => {
    expect(schema('GET /api/home').metrics.items.required).toContain('periodLabel');
    expect(schema('GET /api/metrics/:id').metric.required).toContain('periodLabel');
  });
});

describe('audit page (R33)', () => {
  const { request } = api['GET /api/admin/audit'];

  it('takes an opaque cursor, and an action filter (R37)', () => {
    const query = { cursor: `2026-12-22T00:00:00.123456Z_${randomUUID()}`, action: 'grant.add' };
    expect(request.parse({ ...query, limit: '50' })).toEqual({ ...query, limit: 50 });
    expect(request.safeParse({ action: 'grant.create' }).success).toBe(false); // not on the list (R58)
    expect(request.parse({})).toEqual({});
    expect(request.safeParse({ before: '2026-12-22T00:00:00.000Z' }).success).toBe(false);
    const { response } = api['GET /api/admin/audit'];
    expect(response.safeParse({ entries: [], nextCursor: null }).success).toBe(true);
    expect(response.safeParse({ entries: [] }).success).toBe(false);
  });
});

describe('text that the database would refuse (R33)', () => {
  const nul = 'a\0b';
  const uuid = randomUUID();

  it.each<[keyof typeof api, (s: string) => object]>([
    ['POST /auth/signup', (s) => ({ email: 'a@b.test', name: s, password: 'x'.repeat(12) })],
    ['POST /api/orgs', (s) => ({ name: s })],
    ['POST /api/admin/groups', (s) => ({ name: s })],
    ['POST /api/admin/labels', (s) => ({ name: s, restricted: false })],
    ['PATCH /api/metrics/:id', (s) => ({ description: s })],
    ['PATCH /api/metrics/:id', (s) => ({ synonyms: [s] })],
    ['GET /api/metrics', (s) => ({ q: s })],
    ['GET /api/admin/audit', (s) => ({ cursor: s })],
    ['POST /api/admin/connections', (s) => ({ kind: 'generic', name: s, credentials: {} })],
    ['PATCH /api/admin/metrics/:id', (s) => ({ name: s })],
    ['POST /api/ask', (s) => ({ question: s, metricId: uuid })],
  ])('%s refuses a NUL character', (route, request) => {
    expect(api[route].request.safeParse(request('ab')).success).toBe(true);
    expect(api[route].request.safeParse(request(nul)).success).toBe(false);
  });

  it('exports the schema for an id in a path', () => {
    const id = randomUUID();
    expect(pathId.parse(id)).toBe(id);
    for (const bad of ['', 'nope', `${id}x`, undefined]) expect(pathId.safeParse(bad).success).toBe(false);
  });
});

describe('rules in the metric PATCH (R35)', () => {
  const patch = api['PATCH /api/admin/metrics/:id'].request;
  const rule = { kind: 'stale', staleMinutes: 60 };

  it('takes the id of the rule to update in place, or none for a new one', () => {
    const rules = [{ ...rule, id: randomUUID() }, rule, { kind: 'threshold', op: '<', threshold: 1, forMinutes: 0, id: randomUUID() }];
    expect(patch.parse({ rules })).toEqual({ rules });
    expect(patch.safeParse({ rules: [{ ...rule, id: 'nope' }] }).success).toBe(false);
  });

  it('takes no id when the metric is created', () => {
    const create = api['POST /api/admin/metrics'].request.shape.rules;
    expect(create.safeParse([rule]).success).toBe(true);
    expect(create.safeParse([{ ...rule, id: randomUUID() }]).success).toBe(false);
  });

  it('returns each rule with its id', () => {
    const { properties } = JSON.parse(JSON.stringify(z.toJSONSchema(api['GET /api/admin/metrics'].response, { io: 'output' })));
    for (const variant of properties.metrics.items.properties.rules.items.oneOf) expect(variant.required).toContain('id');
  });
});

it('takes no invitation token on the Google sign-in address (R42)', () => {
  const { request } = api['GET /auth/google'];
  expect(request.parse({})).toEqual({});
  expect(request.safeParse({ invite: 'abc' }).success).toBe(false);
});

it('caps the reason a connector may show (R57)', () => {
  expect(new SourceError('permission denied').reason).toBe('permission denied');
  expect(new SourceError('x'.repeat(5000)).reason).toHaveLength(200);
});

it('keeps the name of a new organization in its audit entry (R58)', async () => {
  const [row] = await t.db.asOrg(p.org, (tx) => tx.query("SELECT detail FROM audit_log WHERE action = 'org.create'"));
  const [org] = await t.db.asOrg(p.org, (tx) => tx.query('SELECT name FROM orgs WHERE id = $1', [p.org]));
  expect(row).toEqual({ detail: { name: (org as { name: string }).name } });
});

it('knows every audit action the database writes itself (R58)', () => {
  const sql = readFileSync(new URL('../../db/migrations/0002_access.sql', import.meta.url), 'utf8');
  const written = [...sql.matchAll(/v_person, '([a-z]+\.[a-z]+)'/g)].map((m) => m[1]);
  expect(written).toEqual(['org.create']);
  for (const action of written) expect(auditAction.safeParse(action).success).toBe(true);
});

it('records what happened outside Pulse without naming a person (R58)', async () => {
  await t.db.asOrg(p.org, (tx) => audit(tx, null, 'slack.uninstall', 'T1', { source: 'slack' }));
  const rows = await t.db.asOrg(p.org, (tx) => tx.query("SELECT actor_person_id FROM audit_log WHERE action = 'slack.uninstall'"));
  expect(rows).toEqual([{ actor_person_id: null }]);
});

it('shows a short sample of the reply in a preview, whether or not a number was found (R63)', () => {
  const { response } = api['POST /api/admin/preview'];
  expect(response.safeParse({ ok: true, points: [], sample: '{"n":1}' }).success).toBe(true);
  expect(response.safeParse({ ok: false, reason: 'No number at "n"', sample: '{}' }).success).toBe(true);
  expect(response.safeParse({ ok: true, points: [], sample: null }).success).toBe(true); // no raw reply to show
  expect(response.safeParse({ ok: true, points: [], sample: 'x'.repeat(4001) }).success).toBe(false);
});
