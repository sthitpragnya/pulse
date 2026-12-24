import { afterAll, beforeAll, expect, it } from 'vitest';
import { call, company, type Company } from './admin.ts';
import { answer, PASSWORD, uniqueEmail, world, type World } from './helpers.ts';

let w: World;
let c: Company;
beforeAll(async () => {
  w = await world();
  c = await company(w);
});
afterAll(() => w?.t.drop());

const statuses = async (requests: Promise<Response>[]) => (await Promise.all(requests)).map((r) => r.status).sort();
const forPerson = (personId: string, metricId: string) => ({ who: { kind: 'person', personId }, what: { metricId }, level: 1 });

it('of two admins demoting or removing each other one is too late, also when a third remains', async () => {
  const org = await company(w);
  for (let i = 0; i < 3; i++) {
    const [a, b] = [await org.member(true), await org.member(true)];
    const demote = (by: Company['b'], id: string) => by.req('PATCH', `/api/admin/people/${id}`, { body: { isAdmin: false } });
    expect(await statuses([demote(a.b, b.person), demote(b.b, a.person)])).toEqual([200, 403]);
    const [d, e] = [await org.member(true), await org.member(true)];
    const both = await statuses([d.b.delete(`/api/admin/people/${e.person}`), e.b.delete(`/api/admin/people/${d.person}`)]);
    // 401 when the first removal was finished before the second request's session was read.
    expect([[200, 403], [200, 401]]).toContainEqual(both);
  }
});

it('a person removed by two admins at once is recorded once', async () => {
  const [second, u] = [await c.member(true), await c.member()];
  const { result } = await c.audited(() => statuses([c.b, second.b].map((b) => b.delete(`/api/admin/people/${u.person}`))));
  expect(result).toEqual([200, 404]);
  expect(await w.sql('SELECT id FROM sessions WHERE person_id = $1', [u.person])).toEqual([]);
});

it('a group deleted, or a person removed, while being granted to leaves no grant and no server error', async () => {
  const metric = await c.metric('Race');
  for (let i = 0; i < 5; i++) {
    const [group, u] = [await c.group(`Race ${i}`), await c.member()];
    const [toGroup, , toPerson] = await Promise.all([
      c.b.post('/api/admin/grants', { who: { kind: 'group', groupId: group }, what: { metricId: metric }, level: 1 }),
      c.b.delete(`/api/admin/groups/${group}`),
      c.b.post('/api/admin/grants', forPerson(u.person, metric)),
      c.b.delete(`/api/admin/people/${u.person}`),
    ]);
    for (const res of [toGroup!, toPerson!]) expect([200, 404]).toContain(res.status);
    expect(await w.inOrg(c.org, 'SELECT id FROM grants WHERE group_id = $1 OR person_id = $2', [group, u.person])).toEqual([]);
  }
});

it('ids in capitals still mark a self-grant and name a member once', async () => {
  const { entry } = await c.audited(async () =>
    call(c.b, 'POST /api/admin/grants', { body: forPerson(c.person.toUpperCase(), await c.metric('Caps')) }),
  );
  expect(entry.detail.self_grant).toBe(true);
  const [id, u] = [await c.group('Caps'), await c.member()];
  const memberIds = [u.person, u.person.toUpperCase()];
  const changed = await c.audited(() => call(c.b, 'PATCH /api/admin/groups/:id', { id, body: { memberIds } }));
  expect(changed.result.group.memberIds).toEqual([u.person]);
  expect(changed.entry.detail).toEqual({ name: 'Caps', added: [{ id: u.person, name: u.email }], removed: [] });
});

it('a grant on an archived metric is not found, and a change that changes nothing is not recorded', async () => {
  const metric = await c.metric('Archived');
  await w.inOrg(c.org, 'UPDATE metrics SET archived_at = now() WHERE id = $1', [metric]);
  const label = await c.label('same');
  const group = await c.group('same');
  const before = [await c.state(), await c.audits()];
  expect(await answer(await c.b.post('/api/admin/grants', forPerson(c.person, metric)))).toEqual([404, { error: 'not_found' }]);
  await call(c.b, 'PATCH /api/admin/people/:id', { id: c.person, body: { isAdmin: true } });
  await call(c.b, 'PATCH /api/admin/labels/:id', { id: label, body: { name: 'same', restricted: false } });
  await call(c.b, 'PATCH /api/admin/groups/:id', { id: group, body: { memberIds: [] } });
  await call(c.b, 'PATCH /api/admin/settings', { body: { aiEnabled: true } });
  expect([await c.state(), await c.audits()]).toEqual(before);
});

it('an audit cursor with an impossible date is invalid', async () => {
  for (const at of ['0000-01-01T00:00:00.000000Z', '2026-02-30T00:00:00.000000Z']) {
    expect(await answer(await c.b.get(`/api/admin/audit?cursor=${at}_${c.person}`)), at).toEqual([400, { error: 'invalid' }]);
  }
});

it('a direct grant is dated in the zone of the person who holds it', async () => {
  const u = await c.member();
  await call(u.b, 'PATCH /api/me/settings', { body: { timeZone: 'Asia/Kolkata' } });
  await c.grant({ who_kind: 'person', person_id: u.person, metric_id: await c.metric('Dated'), created_at: '2026-12-11T20:00:00Z' });
  const { metrics } = await call(c.b, 'GET /api/admin/people/:id/access', { id: u.person });
  expect(metrics[0]!.reasons[0]!.via).toBe('granted by Priya, 12 Dec');
});

it('a new group or everyone grant on a metric with a restricted label is refused, naming the label (R96)', async () => {
  const [metric, label] = [await c.metric('Margin'), await c.label('restricted:margin', true)];
  await c.tag(metric, label);
  const [group, u] = [await c.group('Margin'), await c.member()];
  const before = [await c.state(), await c.audits()];
  for (const who of [{ kind: 'group', groupId: group }, { kind: 'everyone' }]) {
    expect(await answer(await c.b.post('/api/admin/grants', { who, what: { metricId: metric }, level: 1 }))).toEqual([
      409,
      { error: 'conflict', message: expect.stringContaining('restricted:margin') },
    ]);
  }
  expect([await c.state(), await c.audits()]).toEqual(before);
  expect((await c.b.post('/api/admin/grants', forPerson(u.person, metric))).status).toBe(200);
});

it('access an admin gives themselves through a group or everyone is a self-grant (R96)', async () => {
  const mark = async (run: () => Promise<unknown>) => (await c.audited(run)).entry.detail.self_grant;
  const u = await c.member();
  const metric = await c.metric('Through');
  const grant = (who: object, level: number) => () =>
    call(c.b, 'POST /api/admin/grants', { body: { who, what: { metricId: metric }, level } });
  const members = (id: string, ...memberIds: string[]) => () => call(c.b, 'PATCH /api/admin/groups/:id', { id, body: { memberIds } });
  const group = await c.group('Through');
  const toGroup = { kind: 'group', groupId: group };

  expect(await mark(members(group, c.person))).toBeUndefined(); // the group has no grants yet
  expect(await mark(grant(toGroup, 1))).toBe(true);
  expect(await mark(members(group, c.person, u.person))).toBeUndefined(); // already in
  expect(await mark(members(group, u.person))).toBeUndefined(); // leaves
  expect(await mark(grant(toGroup, 2))).toBeUndefined();
  expect(await mark(members(group, u.person, c.person))).toBe(true);
  expect(await mark(grant({ kind: 'everyone' }, 1))).toBe(true);
});

it('the last owner’s grant on a metric stays, unless the person is removed (R96)', async () => {
  const [a, b, invited] = [await c.member(), await c.member(), await c.member()];
  await w.inOrg(c.org, "UPDATE persons SET status = 'invited' WHERE id = $1", [invited.person]);
  const metric = await c.metric('Owned');
  const own = (values: object) => c.grant({ metric_id: metric, level: 3, ...values });
  const revoke = async (id: string) => (await answer(await c.b.delete(`/api/admin/grants/${id}`)))[0];
  const toPerson = (person_id: string, level = 3) => own({ who_kind: 'person', person_id, level });

  const [ofA, seesOnly, notYet] = [await toPerson(a.person), await toPerson(a.person, 1), await toPerson(invited.person)];
  const before = [await c.state(), await c.audits()];
  expect(await answer(await c.b.delete(`/api/admin/grants/${ofA}`))).toEqual([
    409,
    { error: 'conflict', message: 'A metric needs at least one owner' },
  ]);
  expect([await c.state(), await c.audits()]).toEqual(before);
  expect(await revoke(seesOnly)).toBe(200);
  expect(await revoke(notYet)).toBe(200); // someone who has not accepted owns nothing

  // Of two owners' grants removed at once, one stays.
  const ofB = await toPerson(b.person);
  expect((await Promise.all([revoke(ofA), revoke(ofB)])).sort()).toEqual([200, 409]);
  const [left] = await w.inOrg<{ id: string; person_id: string }>(c.org, 'SELECT id, person_id FROM grants WHERE metric_id = $1', [metric]);

  // An owner through a group counts.
  const group = await c.group('Owners', b.person);
  const ofGroup = await own({ who_kind: 'group', group_id: group });
  expect(await revoke(left!.id)).toBe(200);
  const last = await toPerson(a.person);
  expect(await revoke(ofGroup)).toBe(200);
  expect(await revoke(last)).toBe(409);
  await call(c.b, 'DELETE /api/admin/people/:id', { id: a.person });
  expect(await w.inOrg(c.org, 'SELECT id FROM grants WHERE metric_id = $1', [metric])).toEqual([]);
});

/** Holds a row lock while `run` runs, and lets go after it, or after `ms`. */
async function whileLocked<T>(table: 'orgs' | 'metrics', id: string, run: () => Promise<T>, ms?: number) {
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = w.t.db.asOrg(c.org, async (tx) => {
    await tx.query(`SELECT FROM ${table} WHERE id = $1 FOR NO KEY UPDATE`, [id]);
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  if (ms) setTimeout(release.resolve, ms);
  try {
    return await run();
  } finally {
    release.resolve();
    await holder;
  }
}

it('a change that cannot get its lock within 3 seconds answers conflict and does nothing (R97)', async () => {
  const [u, metric] = [await c.member(), await c.metric('Locked')];
  const own = await c.grant({ who_kind: 'person', person_id: u.person, metric_id: metric, level: 3 });
  const before = [await c.state(), await c.audits()];
  for (const [table, id, run] of [
    ['orgs', c.org, () => c.b.post('/api/admin/groups', { name: 'Late' })],
    ['metrics', metric, () => c.b.delete(`/api/admin/grants/${own}`)], // taken by Pipeline's and Connectors' routes
  ] as const) {
    const started = performance.now();
    // Released after 8 seconds, so that a route without a limit fails here instead of hanging.
    expect(await answer(await whileLocked(table, id, run, 8000))).toEqual([
      409,
      { error: 'conflict', message: expect.stringContaining('try again') },
    ]);
    expect(performance.now() - started).toBeGreaterThan(2500);
    expect(performance.now() - started).toBeLessThan(6000);
  }
  expect([await c.state(), await c.audits()]).toEqual(before);
});

it.each(['a new person', 'someone with an account'])(
  'own settings and an invitation wait at most 3 seconds, and %s can use the invitation afterwards',
  async (who) => {
    const known = who !== 'a new person';
    const u = known ? await w.user() : { b: w.browser(), email: uniqueEmail() };
    await call(c.b, 'POST /api/admin/people', { body: { email: u.email } });
    const token = await w.mail.token(u.email, '/invite');
    const accept = () => u.b.post('/auth/accept-invite', { token, ...(!known && { name: 'New', password: PASSWORD }) });
    const before = await w.inOrg(c.org, 'SELECT * FROM persons ORDER BY id');
    for (const run of [accept, () => c.b.req('PATCH', '/api/me/settings', { body: { digestTime: '07:30' } })]) {
      const started = performance.now();
      expect(await answer(await whileLocked('orgs', c.org, run, 8000))).toEqual([
        409,
        { error: 'conflict', message: expect.stringContaining('try again') },
      ]);
      expect(performance.now() - started).toBeGreaterThan(2500);
      expect(performance.now() - started).toBeLessThan(6000);
    }
    expect(await w.inOrg(c.org, 'SELECT * FROM persons ORDER BY id')).toEqual(before);
    expect((await accept()).status).toBe(200);
    expect(await (await u.b.get('/test/person')).json()).toMatchObject({ orgId: c.org });
  },
);

it('an audit entry has the time of the change, not of the request (R97)', async () => {
  const [{ at: asked }] = (await w.sql('SELECT clock_timestamp() AS at')) as [{ at: Date }];
  const { entry } = await c.audited(() => whileLocked('orgs', c.org, () => c.b.post('/api/admin/groups', { name: 'Waited' }), 1000));
  const [{ at }] = (await w.inOrg(c.org, 'SELECT at FROM audit_log WHERE id = $1', [entry.id])) as [{ at: Date }];
  expect(at.getTime() - asked.getTime()).toBeGreaterThan(900);
});

it('deleting a group or a label records the grants that go with it (R97)', async () => {
  const [group, label, metric] = [await c.group('Leaving'), await c.label('leaving'), await c.metric('Left')];
  await c.grant({ who_kind: 'group', group_id: group, metric_id: metric, level: 2 });
  await c.grant({ who_kind: 'person', person_id: c.person, label_id: label, level: 1 });
  const ofGroup = await c.audited(() => call(c.b, 'DELETE /api/admin/groups/:id', { id: group }));
  expect(ofGroup.entry.detail).toEqual({
    name: 'Leaving',
    grants: [{ name: 'Left', whoName: 'Leaving', who: { kind: 'group', groupId: group }, what: { metricId: metric }, level: 2 }],
  });
  const ofLabel = await c.audited(() => call(c.b, 'DELETE /api/admin/labels/:id', { id: label }));
  expect(ofLabel.entry.detail).toEqual({
    name: 'leaving',
    grants: [{ name: 'leaving', whoName: 'Priya', who: { kind: 'person', personId: c.person }, what: { labelId: label }, level: 1 }],
  });
});

it('a name with half a surrogate pair is invalid', async () => {
  const name = 'a\ud800';
  expect(await answer(await c.b.post('/api/admin/groups', { name }))).toEqual([400, { error: 'invalid' }]);
  expect(await answer(await c.b.post('/api/admin/labels', { name, restricted: false }))).toEqual([400, { error: 'invalid' }]);
  expect((await c.b.post('/api/admin/groups', { name: 'ok 😀' })).status).toBe(200);
});
