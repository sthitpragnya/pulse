import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerQuery } from '../helpers/db.ts';
import { adminRoutes, call, company, sees, type Company } from './admin.ts';
import { answer, uniqueEmail, world, type World } from './helpers.ts';

let w: World;
let c: Company;
let u: Awaited<ReturnType<Company['member']>>;
beforeAll(async () => {
  w = await world();
  c = await company(w);
  u = await c.member();
});
afterAll(() => w?.t.drop());

const unique = (name: string) => `${name} ${randomUUID().slice(0, 8)}`;
const post = (body: object, b = c.b) => b.req('POST', '/api/admin/grants', { body });
const give = async (who: object, what: object, level: number) =>
  (await call(c.b, 'POST /api/admin/grants', { body: { who, what, level } })).grant;
const revoke = (id: string) => call(c.b, 'DELETE /api/admin/grants/:id', { id });
const person = (personId: string) => ({ kind: 'person', personId });
const ofGroup = (groupId: string) => ({ kind: 'group', groupId });
const everyone = { kind: 'everyone' };
const newGroup = async (name = unique('Group')) => (await call(c.b, 'POST /api/admin/groups', { body: { name } })).group;
const newLabel = async (restricted = false, name = unique('label')) =>
  (await call(c.b, 'POST /api/admin/labels', { body: { name, restricted } })).label;
const members = (id: string, memberIds: string[]) => call(c.b, 'PATCH /api/admin/groups/:id', { id, body: { memberIds } });
const restrict = (id: string, restricted: boolean) => c.b.req('PATCH', `/api/admin/labels/${id}`, { body: { restricted } });

describe('grants', () => {
  it('go to a person, a group or everyone, on a metric or a label, and end when removed', async () => {
    const group = await newGroup();
    await members(group.id, [u.person]);
    for (const who of [person(u.person), ofGroup(group.id), everyone]) {
      for (const onLabel of [false, true]) {
        const metric = await c.metric(unique('M'));
        const label = await newLabel();
        await c.tag(metric, label.id);
        const what = onLabel ? { labelId: label.id } : { metricId: metric };
        const made = await c.audited(() => give(who, what, 2));
        expect(made.result).toMatchObject({ who, what, level: 2, grantedBy: c.person });
        expect((await call(c.b, 'GET /api/admin/grants')).grants).toContainEqual(made.result);
        expect((await sees(u.b))[metric]).toBe(2);
        const gone = await c.audited(() => revoke(made.result.id));
        expect((await sees(u.b))[metric]).toBeUndefined();
        for (const [entry, action] of [[made.entry, 'grant.add'], [gone.entry, 'grant.remove']] as const) {
          expect(entry).toMatchObject({ action, actor_person_id: c.person, target: made.result.id, detail: { level: 2 } });
          expect(entry.detail.name).toEqual(expect.any(String));
          expect(entry.detail.self_grant).toBe(who === everyone && action === 'grant.add' ? true : undefined); // everyone includes the admin
        }
      }
    }
  });

  it('record who got what under their names', async () => {
    const name = unique('Finance');
    const group = await newGroup(name);
    const metric = await c.metric(unique('Refunds'));
    const [{ name: metricName }] = (await w.inOrg(c.org, 'SELECT name FROM metrics WHERE id = $1', [metric])) as [{ name: string }];
    const made = await c.audited(() => give(ofGroup(group.id), { metricId: metric }, 1));
    const gone = await c.audited(() => revoke(made.result.id));
    for (const { detail } of [made.entry, gone.entry]) {
      expect(JSON.stringify(detail)).toContain(name);
      expect(JSON.stringify(detail)).toContain(metricName);
    }
  });

  it('made by an admin to themselves work, and are marked self_grant', async () => {
    const metric = await c.metric('Revenue');
    expect((await sees(c.b))[metric]).toBeUndefined();
    const { entry } = await c.audited(() => give(person(c.person), { metricId: metric }, 1));
    expect(entry.detail.self_grant).toBe(true);
    expect((await sees(c.b))[metric]).toBe(1);
  });

  it('never give Own to everyone', async () => {
    const metric = await c.metric(unique('M'));
    const label = await newLabel();
    const before = [await c.state(), await c.audits()];
    for (const what of [{ metricId: metric }, { labelId: label.id }]) {
      expect(await answer(await post({ who: everyone, what, level: 3 }))).toEqual([400, { error: 'invalid' }]);
    }
    expect([await c.state(), await c.audits()]).toEqual(before);
  });

  it('are refused when malformed, also with a granter of the caller’s choosing (R18)', async () => {
    const metric = await c.metric(unique('M'));
    const good = { who: everyone, what: { metricId: metric }, level: 1 };
    for (const body of [
      { ...good, level: 0 },
      { ...good, level: 4 },
      { ...good, who: { kind: 'domain', domain: 'a.test' } },
      { ...good, who: { kind: 'everyone', personId: u.person } },
      { ...good, what: {} },
      { ...good, what: { metricId: metric, labelId: randomUUID() } },
      { ...good, grantedBy: u.person },
    ]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('conflict when identical, also when two are made at once; another level does not', async () => {
    const group = await newGroup();
    const metric = await c.metric(unique('M'));
    for (const who of [person(u.person), ofGroup(group.id), everyone]) {
      const body = { who, what: { metricId: metric }, level: 1 };
      expect((await post(body)).status).toBe(200);
      const before = await c.audits();
      expect((await answer(await post(body)))[0]).toBe(409);
      expect((await answer(await post(body)))[1]).toMatchObject({ error: 'conflict' });
      expect(await c.audits()).toEqual(before);
      expect((await post({ ...body, level: 2 })).status).toBe(200);
    }
    const body = { who: person(c.person), what: { metricId: metric }, level: 1 };
    const both = await Promise.all([post(body), post(body)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('are deleted once when two admins do it at once', async () => {
    const second = await c.member(true);
    const grant = await give(everyone, { metricId: await c.metric(unique('M')) }, 1);
    const before = (await c.audits()).length;
    const both = await Promise.all([c.b, second.b].map((b) => b.delete(`/api/admin/grants/${grant.id}`)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    expect((await c.audits()).length).toBe(before + 1);
  });
});

describe('groups', () => {
  it('are created, renamed, filled, listed and deleted, one audit entry each', async () => {
    const name = unique('Engineering');
    const made = await c.audited(() => newGroup(name));
    const id = made.result.id;
    expect(made.result).toEqual({ id, name, memberIds: [] });
    expect(made.entry).toMatchObject({ action: 'group.create', target: id, actor_person_id: c.person, detail: { name } });

    const next = unique('Platform');
    const both = await c.audited(() => call(c.b, 'PATCH /api/admin/groups/:id', { id, body: { name: next, memberIds: [u.person] } }));
    expect(both.result.group).toEqual({ id, name: next, memberIds: [u.person] });
    expect(both.entry).toMatchObject({ action: 'group.update', target: id });
    expect([name, next]).toContain(both.entry.detail.name);
    expect((await call(c.b, 'GET /api/admin/groups')).groups).toContainEqual(both.result.group);
    expect((await call(c.b, 'GET /api/admin/people')).people.find((p) => p.id === u.person)!.groupIds).toContain(id);

    const gone = await c.audited(() => call(c.b, 'DELETE /api/admin/groups/:id', { id }));
    expect(gone.entry).toMatchObject({ action: 'group.delete', target: id, detail: { name: next } });
    expect((await call(c.b, 'GET /api/admin/groups')).groups.map((g) => g.id)).not.toContain(id);
  });

  it('change access on the next request', async () => {
    const group = await newGroup();
    const metric = await c.metric(unique('M'));
    await give(ofGroup(group.id), { metricId: metric }, 2);
    expect((await sees(u.b))[metric]).toBeUndefined();
    await members(group.id, [u.person]);
    expect((await sees(u.b))[metric]).toBe(2);
    await members(group.id, []);
    expect((await sees(u.b))[metric]).toBeUndefined();
    await members(group.id, [u.person]);
    await call(c.b, 'DELETE /api/admin/groups/:id', { id: group.id });
    expect((await sees(u.b))[metric]).toBeUndefined();
  });

  it('take a member named twice without failing', async () => {
    const group = await newGroup();
    const res = await c.b.req('PATCH', `/api/admin/groups/${group.id}`, { body: { memberIds: [u.person, u.person] } });
    expect([200, 400]).toContain(res.status);
  });

  it('have unique names', async () => {
    const a = await newGroup();
    const b = await newGroup();
    const before = [await c.state(), await c.audits()];
    for (const res of [
      await c.b.post('/api/admin/groups', { name: a.name }),
      await c.b.req('PATCH', `/api/admin/groups/${b.id}`, { body: { name: a.name } }),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'conflict' });
    }
    expect([await c.state(), await c.audits()]).toEqual(before);
  });

  it('are deleted once when two admins do it at once', async () => {
    const second = await c.member(true);
    for (let i = 0; i < 3; i++) {
      const group = await newGroup();
      const before = (await c.audits()).length;
      const both = await Promise.all([c.b, second.b].map((b) => b.delete(`/api/admin/groups/${group.id}`)));
      expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
      expect((await c.audits()).length).toBe(before + 1);
    }
  });
});

describe('labels', () => {
  it('are created, changed, listed and deleted, one audit entry each', async () => {
    const name = unique('company-wide');
    const made = await c.audited(() => newLabel(false, name));
    const id = made.result.id;
    expect(made.result).toEqual({ id, name, restricted: false });
    expect(made.entry).toMatchObject({ action: 'label.create', target: id, actor_person_id: c.person, detail: { name } });
    const next = unique('all-hands');
    const changed = await c.audited(() => call(c.b, 'PATCH /api/admin/labels/:id', { id, body: { name: next, restricted: true } }));
    expect(changed.result.label).toEqual({ id, name: next, restricted: true });
    expect(changed.entry).toMatchObject({ action: 'label.update', target: id });
    expect([name, next]).toContain(changed.entry.detail.name);
    expect((await call(c.b, 'GET /api/admin/labels')).labels).toContainEqual(changed.result.label);
    const gone = await c.audited(() => call(c.b, 'DELETE /api/admin/labels/:id', { id }));
    expect(gone.entry).toMatchObject({ action: 'label.delete', target: id, detail: { name: next } });
    expect((await call(c.b, 'GET /api/admin/labels')).labels.map((l) => l.id)).not.toContain(id);
  });

  it('have unique names', async () => {
    const a = await newLabel();
    const b = await newLabel();
    for (const res of [
      await c.b.post('/api/admin/labels', { name: a.name, restricted: true }),
      await c.b.req('PATCH', `/api/admin/labels/${b.id}`, { body: { name: a.name } }),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'conflict' });
    }
  });

  it('cannot be deleted while a metric carries them (R10)', async () => {
    const label = await newLabel(true);
    await c.tag(await c.metric(unique('M')), label.id);
    const before = [await c.state(), await c.audits()];
    expect((await c.b.delete(`/api/admin/labels/${label.id}`)).status).toBe(409);
    expect([await c.state(), await c.audits()]).toEqual(before);
  });

  it('that are restricted accept grants to named people only', async () => {
    const label = await newLabel(true);
    const group = await newGroup();
    const before = [await c.state(), await c.audits()];
    for (const who of [ofGroup(group.id), everyone]) {
      expect([400, 409]).toContain((await post({ who, what: { labelId: label.id }, level: 1 })).status);
    }
    expect([await c.state(), await c.audits()]).toEqual(before);
    await give(person(u.person), { labelId: label.id }, 3);
  });

  it('cannot be restricted while a group or everyone has a grant on them', async () => {
    const group = await newGroup();
    for (const who of [ofGroup(group.id), everyone]) {
      const label = await newLabel();
      await give(person(u.person), { labelId: label.id }, 1);
      const shared = await give(who, { labelId: label.id }, 1);
      const before = [await c.state(), await c.audits()];
      expect([400, 409]).toContain((await restrict(label.id, true)).status);
      expect([await c.state(), await c.audits()]).toEqual(before);
      await revoke(shared.id);
      expect((await restrict(label.id, true)).status).toBe(200);
    }
  });

  it('that are restricted keep group and everyone grants from reaching their metrics', async () => {
    const group = await newGroup();
    await members(group.id, [u.person]);
    const metric = await c.metric(unique('MRR'));
    await c.tag(metric, (await newLabel(true)).id);
    // Accepted or refused, neither may open the metric.
    await post({ who: ofGroup(group.id), what: { metricId: metric }, level: 1 });
    await post({ who: everyone, what: { metricId: metric }, level: 1 });
    expect((await sees(u.b))[metric]).toBeUndefined();
  });

  for (const how of ['lifting the restriction', 'detaching the label'] as const) {
    it(`bring older group grants back on ${how}, and the admin routes show whose`, async () => {
      const name = unique('Sales');
      const group = await newGroup(name);
      await members(group.id, [u.person]);
      const metric = await c.metric(unique('Pipeline'));
      const team = await newLabel();
      await c.tag(metric, team.id);
      const viaLabel = await give(ofGroup(group.id), { labelId: team.id }, 1);
      const direct = await give(ofGroup(group.id), { metricId: metric }, 2);
      const forAll = await give(everyone, { metricId: metric }, 1);
      const secret = await newLabel(true);
      await c.tag(metric, secret.id);
      expect((await sees(u.b))[metric]).toBeUndefined();

      // The dormant grants are still listed, with who holds them.
      const { grants } = await call(c.b, 'GET /api/admin/grants');
      expect(grants).toEqual(expect.arrayContaining([viaLabel, direct, forAll]));
      expect((await call(c.b, 'GET /api/admin/groups')).groups).toContainEqual({ id: group.id, name, memberIds: [u.person] });
      expect((await call(c.b, 'GET /api/admin/labels')).labels).toContainEqual(secret);

      if (how === 'detaching the label') await c.untag(metric, secret.id);
      else expect((await restrict(secret.id, false)).status).toBe(200);
      expect((await sees(u.b))[metric]).toBe(2);
    });
  }
});

describe('text', () => {
  it('with a NUL character is refused everywhere', async () => {
    const group = await newGroup();
    const label = await newLabel();
    const before = [await c.state(), await c.audits()];
    for (const [method, path, body] of [
      ['POST', '/api/admin/groups', { name: 'a\0b' }],
      ['PATCH', `/api/admin/groups/${group.id}`, { name: 'a\0b' }],
      ['POST', '/api/admin/labels', { name: 'a\0b', restricted: false }],
      ['PATCH', `/api/admin/labels/${label.id}`, { name: 'a\0b' }],
      ['POST', '/api/admin/people', { email: 'a\0b@a.test' }],
      ['GET', '/api/admin/audit?cursor=a%00b'],
      ['GET', '/api/admin/audit?action=group.create%00'],
    ] as const) {
      expect(await answer(await c.b.req(method, path, { body })), `${method} ${path}`).toEqual([400, { error: 'invalid' }]);
    }
    for (const name of ['', '   ', 'x'.repeat(201)]) {
      expect((await c.b.post('/api/admin/groups', { name })).status).toBe(400);
      expect((await c.b.post('/api/admin/labels', { name, restricted: false })).status).toBe(400);
    }
    expect([await c.state(), await c.audits()]).toEqual(before);
  });
});

describe('the audit log', () => {
  const entries = async (b: Company['b'], query = '') => call(b, 'GET /api/admin/audit', { query });
  /** Every page to the end. */
  async function walk(b: Company['b'], params: Record<string, string>) {
    const seen: Awaited<ReturnType<typeof entries>>['entries'] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 200; page++) {
      const got: Awaited<ReturnType<typeof entries>> = await entries(b, `?${new URLSearchParams({ ...params, ...(cursor && { cursor }) })}`);
      expect(got.entries.length).toBeLessThanOrEqual(Number(params.limit));
      seen.push(...got.entries);
      if (!(cursor = got.nextCursor)) return seen;
    }
    throw new Error('the cursor never ends');
  }

  async function filled() {
    const org = await company(w);
    // One transaction: these share their time to the microsecond.
    await w.t.db.asOrg(org.org, async (tx) => {
      for (let i = 0; i < 7; i++) {
        await tx.query(
          "INSERT INTO audit_log (org_id, actor_person_id, action, target, detail) VALUES (app.current_org(), $1, $2, $3, $4)",
          [org.person, i % 2 ? 'group.create' : 'label.create', `same-${i}`, JSON.stringify({ name: `same ${i}` })],
        );
      }
    });
    // Apart by less than a millisecond, which only the owner can write.
    for (const micro of ['000100', '000200', '000300']) {
      await ownerQuery(
        w.t.ownerUrl,
        `INSERT INTO audit_log (org_id, actor_person_id, action, target, at)
         VALUES ('${org.org}', '${org.person}', 'group.create', 'micro-${micro}', '2030-01-01T00:00:00.${micro}Z')`,
      );
    }
    // Done outside Pulse: no actor (R58).
    await w.inOrg(
      org.org,
      "INSERT INTO audit_log (org_id, actor_person_id, action, target, detail) VALUES (app.current_org(), NULL, 'slack.uninstall', 'T1', '{\"source\":\"slack\"}')",
    );
    return org;
  }

  it('pages newest first without skipping or repeating', async () => {
    const org = await filled();
    const all = (await org.audits()).map((a) => a.id).sort();
    expect(all).toHaveLength(12); // with org.create
    for (const limit of ['1', '3', '200']) {
      const seen = await walk(org.b, { limit });
      expect(seen.map((e) => e.id).sort(), `limit ${limit}`).toEqual(all);
      expect(seen.slice(0, 3).map((e) => e.target)).toEqual(['micro-000300', 'micro-000200', 'micro-000100']);
      const times = seen.map((e) => Date.parse(e.at));
      expect(times).toEqual([...times].sort((a, b) => b - a));
    }
  });

  it('shows who, what and the stored detail, with no actor when there was none', async () => {
    const org = await filled();
    const { entries: got } = await entries(org.b);
    const mine = got.find((e) => e.target === 'same-1')!;
    expect(mine).toMatchObject({ actorId: org.person, actorName: 'Priya', action: 'group.create' });
    expect(JSON.parse(mine.detail)).toEqual({ name: 'same 1' });
    expect(got.find((e) => e.action === 'slack.uninstall')).toMatchObject({ actorId: null, actorName: null });
  });

  it('filters by action, across pages', async () => {
    const org = await filled();
    const seen = await walk(org.b, { limit: '2', action: 'group.create' });
    expect(seen.map((e) => e.action)).toEqual(Array(6).fill('group.create'));
    expect(new Set(seen.map((e) => e.id)).size).toBe(6);
    expect(await entries(org.b, '?action=grant.add')).toEqual({ entries: [], nextCursor: null });
  });

  it('never shows another organization’s entries, also with its cursor', async () => {
    const org = await filled();
    const theirs = await entries(org.b, '?limit=2');
    const other = await company(w);
    const got = await entries(other.b, `?${new URLSearchParams({ cursor: theirs.nextCursor! })}`);
    const own = (await other.audits()).map((a) => a.id);
    expect(got.entries.filter((e) => !own.includes(e.id))).toEqual([]);
  });

  it('refuses a made-up action, limit or cursor', async () => {
    for (const query of ['action=all', 'limit=0', 'limit=201', 'cursor=nonsense', `cursor=${encodeURIComponent("' OR 1=1 --")}`, 'org=x']) {
      expect(await answer(await c.b.get(`/api/admin/audit?${query}`)), query).toEqual([400, { error: 'invalid' }]);
    }
  });

  it('has no route that changes or deletes an entry', async () => {
    await newGroup();
    const before = await c.audits();
    const id = before[0]!.id;
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const path of ['/api/admin/audit', `/api/admin/audit/${id}`]) {
        expect((await c.b.req(method, path, { body: {} })).status, `${method} ${path}`).toBe(404);
      }
    }
    expect(await c.audits()).toEqual(before);
  });

  it('is written in the same transaction: no entry, no change', async () => {
    const org = await company(w);
    const target = await org.member();
    const metric = await org.metric('Uptime');
    const ids = {
      person: target.person,
      group: await org.group('Ops', target.person),
      label: await org.label('ops'),
      grant: await org.grant({ who_kind: 'person', person_id: target.person, metric_id: metric }),
      metric,
    };
    const before = [await org.state(), await org.audits()];
    const routes = adminRoutes(ids).filter(([method]) => method !== 'GET');
    routes.push(['POST', '/api/admin/people', { email: uniqueEmail(), isAdmin: true }]);
    await ownerQuery(
      w.t.ownerUrl,
      `CREATE FUNCTION public.no_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit is down'; END $$;
       GRANT EXECUTE ON FUNCTION public.no_audit() TO PUBLIC;
       CREATE TRIGGER no_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION public.no_audit()`,
    );
    try {
      for (const [method, path, body] of routes) {
        expect((await org.b.req(method, path, { body })).status, `${method} ${path}`).toBe(500);
        expect([await org.state(), await org.audits()], `${method} ${path}`).toEqual(before);
      }
    } finally {
      await ownerQuery(w.t.ownerUrl, 'DROP TRIGGER no_audit ON audit_log');
    }
  });
});
