import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminRoutes, call, company, sees, type Company } from './admin.ts';
import { answer, EVIL_ORIGINS, PASSWORD, uniqueEmail, world, type World } from './helpers.ts';

let w: World;
let c: Company;
let other: Company;
beforeAll(async () => {
  w = await world();
  c = await company(w);
  other = await company(w);
});
afterAll(() => w?.t.drop());

/** Real ids of everything a route can name. */
async function things(of: Company) {
  const target = await of.member();
  const metric = await of.metric('Uptime');
  return {
    person: target.person,
    group: await of.group(`Ops ${randomUUID()}`, target.person),
    label: await of.label(`ops ${randomUUID()}`),
    grant: await of.grant({ who_kind: 'person', person_id: target.person, metric_id: metric }),
    metric,
  };
}

describe('who may call the admin routes', () => {
  it('a non-admin gets 403 on every one, even an owner on their own metric, and changes nothing', async () => {
    const owner = await c.member();
    const ids = await things(c);
    await c.grant({ who_kind: 'person', person_id: owner.person, metric_id: ids.metric, level: 3 });
    const before = [await c.state(), await c.audits()];
    const routes = adminRoutes(ids);
    routes.push(['GET', `/api/admin/people/${owner.person}/access`]);
    routes.push(['POST', '/api/admin/grants', { who: { kind: 'person', personId: owner.person }, what: { metricId: ids.metric }, level: 1 }]);
    for (const [method, path, body] of routes) {
      expect(await answer(await owner.b.req(method, path, { body })), `${method} ${path}`).toEqual([403, { error: 'forbidden' }]);
    }
    expect([await c.state(), await c.audits()]).toEqual(before);
  });

  it('nobody signed out, nor from a foreign origin', async () => {
    const ids = await things(c);
    const before = await c.state();
    for (const [method, path, body] of adminRoutes(ids)) {
      expect((await w.browser().req(method, path, { body })).status, `${method} ${path}`).toBe(401);
      if (method !== 'GET') {
        for (const origin of EVIL_ORIGINS) {
          expect((await c.b.req(method, path, { body, origin })).status, `${method} ${path} from ${origin}`).toBe(403);
        }
      }
    }
    for (const path of ['/api/me/access', '/api/me/settings']) {
      expect((await w.browser().req(path.endsWith('access') ? 'GET' : 'PATCH', path, { body: path.endsWith('access') ? undefined : {} })).status).toBe(401);
    }
    expect((await c.b.req('PATCH', '/api/me/settings', { body: {}, origin: 'https://evil.test' })).status).toBe(403);
    expect(await c.state()).toEqual(before);
  });
});

describe('ids', () => {
  const withId: [string, (id: string) => string, object?][] = [
    ['GET', (id) => `/api/admin/people/${id}/access`],
    ['PATCH', (id) => `/api/admin/people/${id}`, { isAdmin: true }],
    ['DELETE', (id) => `/api/admin/people/${id}`, {}],
    ['PATCH', (id) => `/api/admin/groups/${id}`, { name: 'Renamed' }],
    ['PATCH', (id) => `/api/admin/groups/${id}`, { memberIds: [] }],
    ['DELETE', (id) => `/api/admin/groups/${id}`, {}],
    ['DELETE', (id) => `/api/admin/grants/${id}`, {}],
    ['PATCH', (id) => `/api/admin/labels/${id}`, { restricted: true }],
    ['DELETE', (id) => `/api/admin/labels/${id}`, {}],
  ];

  it('of another organization, unknown or not a uuid all answer 404 in a path', async () => {
    const theirs = await things(other);
    const before = [await other.state(), await c.state(), await c.audits()];
    for (const [method, path, body] of withId) {
      const kind = path('x').split('/')[3]!;
      const foreign = { people: theirs.person, groups: theirs.group, grants: theirs.grant, labels: theirs.label }[kind]!;
      for (const id of [foreign, randomUUID(), 'not-a-uuid', `${foreign}%00`]) {
        expect(await answer(await c.b.req(method, path(id), { body })), `${method} ${path(id)}`).toEqual([404, { error: 'not_found' }]);
      }
    }
    expect([await other.state(), await c.state(), await c.audits()]).toEqual(before);
  });

  it('of another organization are unknown in a body too, and nothing is half done', async () => {
    const theirs = await things(other);
    const mine = await things(c);
    const member = await c.member();
    const before = [await c.state(), await c.audits()];
    const bodies: [string, string, (id: string) => object, string][] = [
      ['POST', '/api/admin/grants', (id) => ({ who: { kind: 'person', personId: id }, what: { metricId: mine.metric }, level: 1 }), theirs.person],
      ['POST', '/api/admin/grants', (id) => ({ who: { kind: 'group', groupId: id }, what: { metricId: mine.metric }, level: 1 }), theirs.group],
      ['POST', '/api/admin/grants', (id) => ({ who: { kind: 'everyone' }, what: { metricId: id }, level: 1 }), theirs.metric],
      ['POST', '/api/admin/grants', (id) => ({ who: { kind: 'everyone' }, what: { labelId: id }, level: 1 }), theirs.label],
      ['PATCH', `/api/admin/groups/${mine.group}`, (id) => ({ name: 'Half done', memberIds: [member.person, id] }), theirs.person],
    ];
    for (const [method, path, body, foreign] of bodies) {
      for (const id of [foreign, randomUUID()]) {
        expect(await answer(await c.b.req(method, path, { body: body(id) })), JSON.stringify(body(id))).toEqual([404, { error: 'not_found' }]);
      }
      expect((await c.b.req(method, path, { body: body('not-a-uuid') })).status).toBe(400);
    }
    expect([await c.state(), await c.audits()]).toEqual(before);
  });
});

describe('people', () => {
  it('are listed with status, role and groups, never another organization’s', async () => {
    const org = await company(w);
    const u = await org.member();
    const group = await org.group('Engineering', u.person);
    const email = uniqueEmail();
    const { person: invited } = await call(org.b, 'POST /api/admin/people', { body: { email } });
    const { people } = await call(org.b, 'GET /api/admin/people');
    expect(people).toHaveLength(3);
    expect(people).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: org.person, name: 'Priya', status: 'active', isAdmin: true, groupIds: [] }),
        { id: u.person, email: u.email, name: null, status: 'active', isAdmin: false, groupIds: [group] },
        { id: invited.id, email, name: null, status: 'invited', isAdmin: false, groupIds: [] },
      ]),
    );
  });

  it('are made and unmade admins, audited, with effect on their next request', async () => {
    const u = await c.member();
    const set = (isAdmin: boolean) => call(c.b, 'PATCH /api/admin/people/:id', { id: u.person, body: { isAdmin } });
    const added = await c.audited(() => set(true));
    expect(added.result.person).toMatchObject({ id: u.person, isAdmin: true, status: 'active' });
    expect(added.entry).toMatchObject({ action: 'admin.add', actor_person_id: c.person, target: u.person, detail: { name: u.email } });
    expect((await u.b.get('/api/admin/people')).status).toBe(200);
    const removed = await c.audited(() => set(false));
    expect(removed.entry).toMatchObject({ action: 'admin.remove', target: u.person, detail: { name: u.email } });
    expect((await u.b.get('/api/admin/people')).status).toBe(403);
  });

  it('who were removed cannot be made admins, and get nothing', async () => {
    const u = await c.member();
    const group = await c.group(`G ${randomUUID()}`);
    await call(c.b, 'DELETE /api/admin/people/:id', { id: u.person });
    const before = await c.state();
    const res = await c.b.req('PATCH', `/api/admin/people/${u.person}`, { body: { isAdmin: true } });
    expect([400, 404, 409]).toContain(res.status);
    for (const [method, path, body] of [
      ['PATCH', `/api/admin/groups/${group}`, { memberIds: [u.person] }],
      ['POST', '/api/admin/grants', { who: { kind: 'person', personId: u.person }, what: { metricId: await c.metric('Churn') }, level: 1 }],
    ] as const) {
      expect([400, 404, 409], `${method} ${path}`).toContain((await c.b.req(method, path, { body })).status);
    }
    expect(await c.state()).toEqual(before);
  });

  it('keep at least one admin', async () => {
    const org = await company(w);
    const before = await org.audits();
    const res = await org.b.req('PATCH', `/api/admin/people/${org.person}`, { body: { isAdmin: false } });
    expect(await answer(res)).toEqual([409, { error: 'last_admin' }]);
    expect(await answer(await org.b.delete(`/api/admin/people/${org.person}`))).toEqual([409, { error: 'last_admin' }]);
    expect(await org.audits()).toEqual(before);
    expect((await org.b.get('/api/admin/people')).status).toBe(200);
  });

  it('keep one when two admins demote each other at once', async () => {
    const org = await company(w);
    const second = await org.member(true);
    for (let i = 0; i < 4; i++) {
      await w.inOrg(org.org, 'UPDATE persons SET is_admin = true WHERE id = ANY($1::uuid[])', [[org.person, second.person]]);
      const before = (await org.audits()).length;
      const demote = (b: typeof org.b, id: string) => b.req('PATCH', `/api/admin/people/${id}`, { body: { isAdmin: false } });
      const results = await Promise.all([demote(org.b, second.person), demote(second.b, org.person)]);
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect([403, 409]).toContain(statuses.find((s) => s !== 200));
      expect(await w.inOrg(org.org, 'SELECT id FROM persons WHERE is_admin')).toHaveLength(1);
      expect((await org.audits()).length).toBe(before + 1);
    }
  });

  it('start from nothing when invited again, and may be given groups before they accept', async () => {
    const u = await c.member();
    const old = await c.metric('Old');
    const fresh = await c.metric('Fresh');
    const group = await c.group(`G ${randomUUID()}`, u.person);
    await c.grant({ who_kind: 'group', group_id: group, metric_id: old });
    await call(c.b, 'DELETE /api/admin/people/:id', { id: u.person });
    const { person } = await call(c.b, 'POST /api/admin/people', { body: { email: u.email } });
    expect(person).toMatchObject({ status: 'invited', groupIds: [], isAdmin: false });
    await call(c.b, 'POST /api/admin/grants', { body: { who: { kind: 'person', personId: person.id }, what: { metricId: fresh }, level: 2 } });
    expect((await call(c.b, 'GET /api/admin/people/:id/access', { id: person.id })).metrics).toEqual([]);
    const token = await w.mail.token(u.email, '/invite');
    const b = w.browser();
    await w.login(b, u.email, PASSWORD);
    expect((await b.post('/auth/accept-invite', { token })).status).toBe(200);
    expect(await sees(b)).toEqual({ [fresh]: 2 });
  });
});

describe('my settings', () => {
  const patch = (b: Company['b'], body: object) => b.req('PATCH', '/api/me/settings', { body });

  it('change this organization’s person only, under the current zone name', async () => {
    const org = await company(w);
    const u = await org.member();
    const elsewhere = await w.member(other.org, u.id, u.email);
    const audits = await org.audits();
    expect(await call(u.b, 'PATCH /api/me/settings')).toEqual({ timeZone: 'UTC', digestTime: '09:00' });
    expect(await call(u.b, 'PATCH /api/me/settings', { body: { timeZone: 'Asia/Kolkata', digestTime: '07:30' } })).toEqual({
      timeZone: 'Asia/Kolkata',
      digestTime: '07:30',
    });
    await call(u.b, 'PATCH /api/me/settings', { body: { timeZone: 'Europe/Paris' } });
    expect(await call(u.b, 'PATCH /api/me/settings', { body: { timeZone: 'Asia/Calcutta' } })).toEqual({
      timeZone: 'Asia/Kolkata',
      digestTime: '07:30',
    });
    expect((await w.inOrg(org.org, 'SELECT time_zone FROM persons WHERE id = $1', [u.person]))[0]!.time_zone).toBe('Asia/Kolkata');
    expect((await w.inOrg(other.org, 'SELECT time_zone FROM persons WHERE id = $1', [elsewhere]))[0]!.time_zone).toBe('UTC');
    expect(await org.audits()).toEqual(audits);
  });

  it('refuse an unknown zone, a bad time and anything else', async () => {
    const u = await c.member();
    for (const body of [
      { timeZone: 'Mars/Olympus' },
      { timeZone: 'Mars5' },
      { timeZone: 'UTC\0' },
      { digestTime: '24:00' },
      { digestTime: '9:00' },
      { timeZone: 'Asia/Kolkata', isAdmin: true },
    ]) {
      expect(await answer(await patch(u.b, body)), JSON.stringify(body)).toEqual([400, { error: 'invalid' }]);
    }
    expect(await call(u.b, 'PATCH /api/me/settings')).toEqual({ timeZone: 'UTC', digestTime: '09:00' });
  });

  it('need a chosen organization', async () => {
    const u = await w.user();
    expect((await patch(u.b, {})).status).toBe(401);
    expect((await u.b.get('/api/me/access')).status).toBe(401);
  });
});

describe('organization settings', () => {
  it('are read with an empty request, changed with an audit entry, and kept apart', async () => {
    const org = await company(w);
    const settings = (body: object = {}) => call(org.b, 'PATCH /api/admin/settings', { body });
    const audits = await org.audits();
    expect(await settings()).toEqual({ aiEnabled: true, aiMonthlyCapUsd: 20 });
    expect(await org.audits()).toEqual(audits);
    const changed = await org.audited(() => settings({ aiEnabled: false, aiMonthlyCapUsd: 12.5 }));
    expect(changed.result).toEqual({ aiEnabled: false, aiMonthlyCapUsd: 12.5 });
    expect(changed.entry).toMatchObject({ action: 'settings.update', actor_person_id: org.person });
    expect(await settings()).toEqual({ aiEnabled: false, aiMonthlyCapUsd: 12.5 });
    expect(await call(other.b, 'PATCH /api/admin/settings')).toEqual({ aiEnabled: true, aiMonthlyCapUsd: 20 });
    for (const body of [{ aiMonthlyCapUsd: -1 }, { aiMonthlyCapUsd: '5' }, { aiEnabled: null }]) {
      expect((await org.b.req('PATCH', '/api/admin/settings', { body })).status).toBe(400);
    }
  });
});
