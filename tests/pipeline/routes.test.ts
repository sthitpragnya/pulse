import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../../src/contracts/api.ts';
import { evaluateRules } from '../../src/pipeline/rules.ts';
import type { Tx } from '../../src/lib/db.ts';
import { rebuildRollups, rollUp } from '../../src/metrics/rollups.ts';
import { spyDb, type Query } from './delivery.ts';
import { testApp } from '../helpers/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert, seedPersonas } from '../helpers/seed.ts';
import { point, world, type MetricOpts } from './world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

// These routes read the current period, so the data is relative to the real clock.
const NOW = new Date();
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Math.floor(NOW.getTime() / DAY) * DAY - n * DAY);

/** Calls the app as this person. A 200 must match the route's contract. */
function client(orgId: string, personId: string | null, db = t.db) {
  const as = personId ? { accountId: randomUUID(), personId, orgId } : null;
  const { app } = testApp({ db, as });
  return async (route: keyof typeof api, params: Record<string, string> = {}, body?: unknown, query = '') => {
    const [method, path] = route.split(' ') as [string, string];
    const url = path.replace(/:(\w+)/g, (_, key: string) => params[key]!) + query;
    const res = await app.request(url, {
      method,
      ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    const json = (await res.json()) as any;
    if (res.status === 200) api[route].response.parse(json);
    return { status: res.status, body: json };
  };
}

const rule = { kind: 'threshold', op: '>', threshold: 500, forMinutes: 0 } as const;

/** One organization with a person at every level on one day metric. */
async function setup(opts: MetricOpts = {}) {
  const w = await world(t);
  const m = await w.metric({ grain: 'day', ...opts });
  const [viewer, alerter, nobody] = [await w.person('viewer'), await w.person('alerter'), await w.person('nobody')];
  await w.grant(m.id, viewer, 1);
  await w.grant(m.id, alerter, 2);
  const is = (person: string | null) => client(w.org, person);
  const rulesInDb = () =>
    w.run<{ id: string; person_id: string | null; for_minutes: number }>(
      'SELECT id, person_id, for_minutes FROM rules WHERE metric_id = $1 ORDER BY created_at, id',
      [m.id],
    );
  const audits = () =>
    w.run<{ action: string; actor_person_id: string }>(
      `SELECT action, actor_person_id FROM audit_log WHERE action <> 'org.create' ORDER BY at`,
    );
  const owners = async (id = m.id) =>
    (await w.run<{ id: string }>('SELECT app.metric_owners($1) AS id', [id])).map((r) => r.id).sort();
  return {
    w,
    m,
    id: { id: m.id },
    viewer,
    alerter,
    nobody,
    is,
    owner: is(w.owner),
    view: is(viewer),
    alert: is(alerter),
    rulesInDb,
    audits,
    owners,
  };
}

const METRIC_ROUTES: [keyof typeof api, object?][] = [
  ['GET /api/metrics/:id'],
  ['GET /api/metrics/:id/series'],
  ['PUT /api/metrics/:id/follow'],
  ['DELETE /api/metrics/:id/follow'],
  ['GET /api/metrics/:id/rules'],
  ['POST /api/metrics/:id/rules', { ...rule, personal: true }],
  ['PATCH /api/metrics/:id/rules/:ruleId', rule],
  ['DELETE /api/metrics/:id/rules/:ruleId'],
  ['PATCH /api/metrics/:id', { description: 'changed' }],
  ['GET /api/metrics/:id/owner-candidates'],
  ['PUT /api/metrics/:id/owners/:personId'],
  ['DELETE /api/metrics/:id/owners/:personId'],
];

describe('hidden things', () => {
  it('omits mrr for junior and answers like it does not exist', async () => {
    const p = await seedPersonas(t.db);
    const junior = client(p.org, p.junior);
    const list = await junior('GET /api/metrics');
    expect(list.body.metrics.map((m: any) => m.id).sort()).toEqual([p.latency, p.signups].sort());
    const hidden = await junior('GET /api/metrics/:id', { id: p.mrr });
    expect(hidden).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(await junior('GET /api/metrics/:id', { id: randomUUID() })).toEqual(hidden);
    const named = await junior('GET /api/metrics', {}, undefined, `?q=${encodeURIComponent(`mrr name ${p.tag}`)}`);
    expect(named.body).toEqual({ metrics: [] });
    expect(JSON.stringify((await junior('GET /api/home')).body)).not.toContain(p.mrr);
  });

  it.each(METRIC_ROUTES)('%s: hidden, archived, unknown and foreign ids are all alike', async (route, body) => {
    const s = await setup();
    const other = await setup();
    const hidden = await s.w.metric({ owners: [] });
    const archived = await s.w.metric({ archivedAt: NOW });
    const ruleId = await s.w.rule(archived.id);
    await s.w.grant(hidden.id, s.alerter, 3);
    const params = { ruleId, personId: s.viewer };
    for (const id of [hidden.id, archived.id, randomUUID(), other.m.id]) {
      expect(await s.owner(route, { ...params, id }, body)).toEqual({
        status: 404,
        body: { error: 'not_found' },
      });
    }
    // Hidden from this person: the viewer has no grant on it. The admin has none on anything.
    for (const caller of [s.view, s.is(s.w.admin), s.is(s.nobody)]) {
      expect(await caller(route, { ...params, id: hidden.id }, body)).toEqual({ status: 404, body: { error: 'not_found' } });
    }
    expect([400, 404]).toContain((await s.owner(route, { ...params, id: 'not-a-uuid' }, body)).status);
  });

  it('reads no owners or followers of a hidden metric, which would make its 404 slower than an unknown one’s', async () => {
    const s = await setup();
    const log: Query[] = [];
    expect((await client(s.w.org, s.nobody, spyDb(t.db, log))('GET /api/metrics/:id', s.id)).status).toBe(404);
    expect(log.filter((q) => q.role === 'org')).toEqual([]);
  });

  it('shows an owner exactly the active followers who can see the metric, 200 of them without a long wait', async () => {
    const s = await setup();
    const follow = (ids: string[]) =>
      s.w.run('INSERT INTO subscriptions (org_id, person_id, metric_id) SELECT app.current_org(), x, $1 FROM unnest($2::uuid[]) x', [s.m.id, ids]);
    const [both, grouped, labelled, removed] = await Promise.all(['both', 'grouped', 'labelled', 'removed'].map(s.w.person));
    const [group, label, elsewhere] = [randomUUID(), randomUUID(), randomUUID()];
    await t.db.asOrg(s.w.org, async (tx) => {
      const org_id = s.w.org;
      await insert(tx, 'groups', { id: group, org_id, name: 'Team' });
      for (const person_id of [both, grouped]) await insert(tx, 'person_groups', { org_id, group_id: group, person_id });
      for (const [id, name] of [[label, 'here'], [elsewhere, 'elsewhere']]) await insert(tx, 'labels', { id, org_id, name });
      await insert(tx, 'metric_labels', { org_id, metric_id: s.m.id, label_id: label });
      const grant = { org_id, granted_by: s.w.admin, level: 1 };
      await insert(tx, 'grants', { ...grant, who_kind: 'group', group_id: group, metric_id: s.m.id });
      await insert(tx, 'grants', { ...grant, who_kind: 'person', person_id: labelled, label_id: label });
      await insert(tx, 'grants', { ...grant, who_kind: 'person', person_id: s.nobody, label_id: elsewhere });
    });
    for (const id of [both!, removed!]) await s.w.grant(s.m.id, id, 1);
    await s.w.run("UPDATE persons SET status = 'removed' WHERE id = $1", [removed]);
    await follow([s.viewer, both!, grouped!, labelled!, removed!, s.nobody]);
    const shown = async () => (await s.owner('GET /api/metrics/:id', s.id)).body.followers.map((p: { id: string }) => p.id).sort();

    expect(await shown()).toEqual([s.viewer, both, grouped, labelled].sort());
    await s.w.run("UPDATE labels SET restricted = true WHERE id = $1", [label]);
    expect(await shown()).toEqual([s.viewer, both, labelled].sort()); // only what was granted to named people
    await s.w.run('UPDATE labels SET restricted = false WHERE id = $1', [label]);

    const many = [];
    for (let i = 0; i < 200; i++) many.push(await s.w.person(`many${i}`));
    await follow(many);
    expect(await shown()).toHaveLength(4);
    await s.w.run("INSERT INTO grants (org_id, granted_by, who_kind, metric_id, level) VALUES (app.current_org(), $1, 'everyone', $2, 1)", [s.w.admin, s.m.id]);
    const started = performance.now();
    expect(await shown()).toEqual([s.viewer, both, grouped, labelled, s.nobody, ...many].sort());
    // Asked once per person on a database without statistics, as this one is, it took 13 s; now 0.1 s.
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('wants a signed-in person on every route', async () => {
    const s = await setup();
    const params = { ...s.id, ruleId: randomUUID(), personId: randomUUID() };
    const all: [keyof typeof api, object?][] = [...METRIC_ROUTES, ['GET /api/home'], ['GET /api/metrics']];
    for (const [route, body] of all) expect((await s.is(null)(route, params, body)).status).toBe(401);
  });
});

describe('reading', () => {
  it('shows the current value, change, owners, and followers to owners only', async () => {
    const s = await setup({ lastSuccessAt: NOW });
    await s.w.store(s.m.id, point(daysAgo(2), 1000), point(daysAgo(1), 1300));
    await s.view('PUT /api/metrics/:id/follow', s.id);

    const { body } = await s.owner('GET /api/metrics/:id', s.id);
    expect(body.metric).toMatchObject({ level: 3, value: 1300, deltaPct: 30, followed: false, pausedReason: null });
    expect(body.metric.periodLabel).not.toBe('');
    expect(body.metric.lastSuccessAt).toBe(NOW.toISOString());
    expect(body.owners.map((p: any) => p.id)).toEqual([s.w.owner]);
    expect(body.followers.map((p: any) => p.id)).toEqual([s.viewer]);

    const seen = (await s.view('GET /api/metrics/:id', s.id)).body;
    expect(seen.metric).toMatchObject({ level: 1, followed: true });
    expect(seen.owners.map((p: any) => p.id)).toEqual([s.w.owner]);
    expect(seen.followers).toBeNull();
  });

  it('shows null, never 0, without data', async () => {
    const s = await setup();
    const { body } = await s.view('GET /api/metrics/:id', s.id);
    expect(body.metric).toMatchObject({ value: null, deltaPct: null });
  });

  it('returns the series of the asked period', async () => {
    const s = await setup();
    await s.w.store(s.m.id, point(daysAgo(20), 5), point(daysAgo(1), 1300));
    const week = await s.view('GET /api/metrics/:id/series', s.id);
    expect(week.body.points).toEqual([{ ts: daysAgo(1).toISOString(), value: 1300, early: false }]);
    const month = await s.view('GET /api/metrics/:id/series', s.id, undefined, '?period=last-30d');
    expect(month.body.points.map((p: any) => p.value)).toEqual([5, 1300]);
    expect((await s.view('GET /api/metrics/:id/series', s.id, undefined, '?period=forever')).status).toBe(400);
  });

  it('searches and filters by label, and says what is followed', async () => {
    const s = await setup();
    const second = await s.w.metric();
    await s.w.grant(second.id, s.viewer, 1);
    const label = randomUUID();
    await t.db.asOrg(s.w.org, async (tx) => {
      await insert(tx, 'labels', { id: label, org_id: s.w.org, name: 'growth' });
      await insert(tx, 'metric_labels', { org_id: s.w.org, metric_id: second.id, label_id: label });
    });
    await s.view('PUT /api/metrics/:id/follow', s.id);
    const ids = async (query = '') =>
      (await s.view('GET /api/metrics', {}, undefined, query)).body.metrics.map((m: any) => m.id).sort();
    expect(await ids()).toEqual([s.m.id, second.id].sort());
    expect(await ids(`?q=${encodeURIComponent(second.name)}`)).toEqual([second.id]);
    expect(await ids(`?labelId=${label}`)).toEqual([second.id]);
    expect(await ids(`?labelId=${randomUUID()}`)).toEqual([]);
    const { body } = await s.view('GET /api/metrics');
    expect(body.metrics.find((m: any) => m.id === s.m.id)).toMatchObject({ followed: true, level: 1 });
    expect(body.metrics.find((m: any) => m.id === second.id)).toMatchObject({
      followed: false,
      labels: [{ id: label, name: 'growth' }],
    });
  });

  it('says on Home and the metric page what each alert fired on, firing and resolved', async () => {
    const s = await setup({ grain: 'instant', lastSuccessAt: new Date(NOW.getTime() - 90 * 60_000) });
    const limit = await s.w.rule(s.m.id, { op: '>', threshold: 500 });
    await s.w.rule(s.m.id, { kind: 'stale' });
    await s.w.store(s.m.id, point(NOW, 600));
    await t.db.asOrg(s.w.org, (tx) => evaluateRules(tx, s.m.id, NOW));
    await s.w.run('UPDATE rules SET threshold = 1000 WHERE id = $1', [limit]);
    await s.w.run(`UPDATE rules SET stale_minutes = 5 WHERE kind = 'stale' AND metric_id = $1`, [s.m.id]);
    const said = [
      { kind: 'stale', op: null, threshold: null, staleMinutes: 60, value: null, unit: 'count' },
      { kind: 'threshold', unit: 'count', op: '>', threshold: 500, staleMinutes: null, value: 600 },
    ];
    const byKind = (list: any[]) => list.sort((a, b) => a.kind.localeCompare(b.kind));
    const shown = async () => [
      byKind((await s.owner('GET /api/home')).body.alerts),
      byKind((await s.owner('GET /api/metrics/:id', s.id)).body.alerts),
    ];
    const [home, page] = await shown();
    expect(home).toMatchObject(said);
    expect(page).toMatchObject(said);
    await s.w.run(`UPDATE alerts SET state = 'resolved', resolved_at = $1`, [NOW]);
    expect((await shown())[1]).toMatchObject(said.map((a) => ({ ...a, state: 'resolved' })));
  });

  it('puts followed and owned metrics on Home, with only the alerts that are yours to see', async () => {
    const s = await setup();
    const unfollowed = await s.w.metric({ owners: [] });
    await s.w.grant(unfollowed.id, s.viewer, 1);
    await s.view('PUT /api/metrics/:id/follow', s.id);
    const shared = await s.w.rule(s.m.id);
    const personal = await s.w.rule(s.m.id, { person_id: s.alerter, threshold: 100 });
    await s.w.store(s.m.id, point(daysAgo(2), 600));
    await t.db.asOrg(s.w.org, (tx) => evaluateRules(tx, s.m.id, NOW));
    const alerts = await s.w.alerts(s.m.id);
    const idOf = (ruleId: string) => alerts.find((a) => a.rule_id === ruleId)!.id;

    const home = (await s.view('GET /api/home')).body;
    expect(home.metrics.map((m: any) => m.id)).toEqual([s.m.id]);
    expect(home.alerts.map((a: any) => a.id)).toEqual([idOf(shared)]);
    expect(home.alerts[0]).toMatchObject({ metricId: s.m.id, state: 'firing', kind: 'threshold', value: 600 });
    expect((await s.owner('GET /api/home')).body.metrics.map((m: any) => m.id)).toEqual([s.m.id]);
    expect((await s.owner('GET /api/metrics/:id', s.id)).body.alerts.map((a: any) => a.id)).toEqual([idOf(shared)]);
    const mine = (await s.alert('GET /api/metrics/:id', s.id)).body.alerts.map((a: any) => a.id);
    expect(mine.sort()).toEqual([idOf(shared), idOf(personal)].sort());

    await s.w.run(`UPDATE alerts SET state = 'resolved', resolved_at = $1`, [NOW]);
    expect((await s.view('GET /api/home')).body.alerts).toEqual([]);
    expect((await s.view('GET /api/metrics/:id', s.id)).body.alerts).toMatchObject([{ state: 'resolved' }]);
  });
});

describe('following and rules', () => {
  it('lets a viewer follow and unfollow, any number of times', async () => {
    const s = await setup();
    const followed = async () => (await s.view('GET /api/metrics/:id', s.id)).body.metric.followed;
    for (const [route, expected] of [
      ['PUT /api/metrics/:id/follow', true],
      ['DELETE /api/metrics/:id/follow', false],
    ] as const) {
      expect((await s.view(route, s.id)).status).toBe(200);
      expect((await s.view(route, s.id)).status).toBe(200);
      expect(await followed()).toBe(expected);
    }
  });

  it('wants Alert for a personal rule and Own for a default rule', async () => {
    const s = await setup();
    const forbidden = { status: 403, body: { error: 'forbidden' } };
    const post = (who: typeof s.owner, personal: boolean) =>
      who('POST /api/metrics/:id/rules', s.id, { ...rule, personal });
    expect(await post(s.view, true)).toEqual(forbidden);
    expect(await post(s.alert, false)).toEqual(forbidden);
    expect(await s.rulesInDb()).toEqual([]);

    const mine = (await post(s.alert, true)).body.rule;
    expect(mine).toMatchObject({ ...rule, personal: true });
    expect(await s.audits()).toEqual([]);
    const shared = (await post(s.owner, false)).body.rule;
    expect(shared).toMatchObject({ personal: false });
    expect(await s.audits()).toMatchObject([{ actor_person_id: s.w.owner }]);
    expect((await s.rulesInDb()).map((r) => [r.id, r.person_id])).toEqual([
      [mine.id, s.alerter],
      [shared.id, null],
    ]);

    const listed = async (who: typeof s.owner) =>
      (await who('GET /api/metrics/:id/rules', s.id)).body.rules.map((r: any) => r.id).sort();
    expect(await listed(s.alert)).toEqual([mine.id, shared.id].sort());
    expect(await listed(s.owner)).toEqual([shared.id]);
    expect(await listed(s.view)).toEqual([shared.id]);
  });

  it('keeps each rule to whom it belongs', async () => {
    const s = await setup();
    const second = await s.w.metric();
    const shared = await s.w.rule(s.m.id);
    const personal = await s.w.rule(s.m.id, { person_id: s.alerter });
    const elsewhere = await s.w.rule(second.id);
    const change = { ...rule, threshold: 900 };
    const patch = (who: typeof s.owner, ruleId: string) =>
      who('PATCH /api/metrics/:id/rules/:ruleId', { ...s.id, ruleId }, change);
    const del = (who: typeof s.owner, ruleId: string) =>
      who('DELETE /api/metrics/:id/rules/:ruleId', { ...s.id, ruleId });

    for (const call of [patch, del]) {
      expect((await call(s.alert, shared)).status).toBe(403);
      expect((await call(s.owner, personal)).status).toBe(404);
      expect((await call(s.owner, elsewhere)).status).toBe(404);
      expect((await call(s.owner, randomUUID())).status).toBe(404);
    }
    expect(await s.rulesInDb()).toHaveLength(2);

    expect((await patch(s.alert, personal)).body.rule).toMatchObject({ id: personal, threshold: 900, personal: true });
    expect((await patch(s.owner, shared)).body.rule).toMatchObject({ id: shared, threshold: 900, personal: false });
    expect((await del(s.alert, personal)).status).toBe(200);
    expect((await del(s.owner, shared)).status).toBe(200);
    expect(await s.rulesInDb()).toEqual([]);
  });

  it('lets a person remove their own alert whatever access they have left, and nothing more (R109)', async () => {
    const s = await setup();
    const shared = await s.w.rule(s.m.id);
    const del = (who: typeof s.owner, ruleId: string) => who('DELETE /api/metrics/:id/rules/:ruleId', { ...s.id, ruleId });
    for (const [who, person] of [[s.view, s.viewer], [s.is(s.nobody), s.nobody]] as const) {
      const own = await s.w.rule(s.m.id, { person_id: person });
      expect((await who('PATCH /api/metrics/:id/rules/:ruleId', { ...s.id, ruleId: own }, rule)).status).toBe(person === s.viewer ? 403 : 404);
      expect((await del(who, own)).status).toBe(200);
      expect((await del(who, own)).status).toBe(404);
    }
    expect((await del(s.view, shared)).status).toBe(403);
    expect((await del(s.is(s.nobody), shared)).status).toBe(404);
    expect((await s.rulesInDb()).map((r) => r.id)).toEqual([shared]);
    expect(await s.audits()).toEqual([]);
  });

  it('takes a year of minutes at most (R109)', async () => {
    const s = await setup({ grain: 'instant' });
    const post = (body: object) => s.owner('POST /api/metrics/:id/rules', s.id, { ...body, personal: false });
    for (const [minutes, status] of [[525_600, 200], [525_601, 400]] as const) {
      expect((await post({ ...rule, forMinutes: minutes })).status).toBe(status);
      expect((await post({ kind: 'stale', staleMinutes: minutes })).status).toBe(status);
    }
  });

  it.each(['day', 'week'] as const)('refuses forMinutes on a %s metric', async (grain) => {
    const s = await setup({ grain });
    const slow = { ...rule, forMinutes: 5 };
    expect((await s.owner('POST /api/metrics/:id/rules', s.id, { ...slow, personal: false })).status).toBe(400);
    expect((await s.alert('POST /api/metrics/:id/rules', s.id, { ...slow, personal: true })).status).toBe(400);
    const ruleId = await s.w.rule(s.m.id);
    expect((await s.owner('PATCH /api/metrics/:id/rules/:ruleId', { ...s.id, ruleId }, slow)).status).toBe(400);
    expect(await s.rulesInDb()).toMatchObject([{ for_minutes: 0 }]);
    const stale = { kind: 'stale', staleMinutes: 60, personal: true };
    expect((await s.alert('POST /api/metrics/:id/rules', s.id, stale)).status).toBe(200);
  });

  it('waits for a grain change that is under way before accepting forMinutes', async () => {
    const s = await setup({ grain: 'instant' });
    let commit!: () => void;
    let changed!: () => void;
    const held = new Promise<void>((resolve) => (commit = resolve));
    const under = new Promise<void>((resolve) => (changed = resolve));
    const changing = t.db.asOrg(s.w.org, async (tx) => {
      await tx.query(`UPDATE metrics SET grain = 'day' WHERE id = $1`, [s.m.id]);
      changed();
      await held;
    });
    await under;
    const post = s.owner('POST /api/metrics/:id/rules', s.id, { ...rule, forMinutes: 5, personal: false });
    await new Promise((resolve) => setTimeout(resolve, 300));
    commit();
    await changing;
    expect((await post).status).toBe(400);
    expect(await s.rulesInDb()).toEqual([]);
  });

  it('accepts forMinutes on an instant metric, and refuses a broken body', async () => {
    const s = await setup({ grain: 'instant' });
    const ok = await s.owner('POST /api/metrics/:id/rules', s.id, { ...rule, forMinutes: 5, personal: false });
    expect(ok.body.rule).toMatchObject({ forMinutes: 5 });
    expect((await s.owner('POST /api/metrics/:id/rules', s.id, {})).status).toBe(400);
  });
});

describe('what owners change', () => {
  it('edits description and synonyms with Own only, and audits it', async () => {
    const s = await setup();
    expect((await s.alert('PATCH /api/metrics/:id', s.id, { description: 'no' })).status).toBe(403);
    await s.owner('PATCH /api/metrics/:id', s.id, { description: 'New accounts', synonyms: ['registrations'] });
    const { body } = await s.owner('PATCH /api/metrics/:id', s.id, { description: 'Accounts created' });
    expect(body).toEqual({ description: 'Accounts created', synonyms: ['registrations'] });
    expect(await s.audits()).toMatchObject([
      { action: 'metric.update', actor_person_id: s.w.owner },
      { action: 'metric.update', actor_person_id: s.w.owner },
    ]);
  });

  it('offers active people who do not own the metric yet, to owners only (R25)', async () => {
    const s = await setup();
    const removed = await s.w.person('removed');
    await s.w.run(`UPDATE persons SET status = 'removed' WHERE id = $1`, [removed]);
    await s.w.run('INSERT INTO persons (org_id, email) VALUES ($1, $2)', [s.w.org, `invited-${s.w.org}@pipeline.test`]);
    expect((await s.alert('GET /api/metrics/:id/owner-candidates', s.id)).status).toBe(403);
    const { body } = await s.owner('GET /api/metrics/:id/owner-candidates', s.id);
    expect(body.people.map((p: any) => p.id).sort()).toEqual([s.w.admin, s.viewer, s.alerter, s.nobody].sort());
  });

  it('adds and removes a personal Own grant, audited, leaving other grants alone', async () => {
    const s = await setup();
    const target = { ...s.id, personId: s.viewer };
    expect((await s.alert('PUT /api/metrics/:id/owners/:personId', target)).status).toBe(403);
    expect((await s.alert('DELETE /api/metrics/:id/owners/:personId', target)).status).toBe(403);

    expect((await s.owner('PUT /api/metrics/:id/owners/:personId', target)).status).toBe(200);
    expect((await s.owner('PUT /api/metrics/:id/owners/:personId', target)).status).toBe(200);
    expect(await s.owners()).toEqual([s.w.owner, s.viewer].sort());
    expect((await s.owner('DELETE /api/metrics/:id/owners/:personId', target)).status).toBe(200);
    expect(await s.owners()).toEqual([s.w.owner]);
    // The View grant they had before is still there.
    expect((await s.view('GET /api/metrics/:id', s.id)).body.metric.level).toBe(1);
    const audits = await s.audits();
    expect(audits.length).toBeGreaterThanOrEqual(2);
    for (const a of audits) expect(a.actor_person_id).toBe(s.w.owner);
  });

  it('audits an owner in Access\'s shape, and marks one who adds themselves (R99)', async () => {
    const s = await setup();
    const group = randomUUID();
    await t.db.asOrg(s.w.org, async (tx) => {
      await insert(tx, 'groups', { id: group, org_id: s.w.org, name: 'Growth' });
      await insert(tx, 'person_groups', { org_id: s.w.org, person_id: s.nobody, group_id: group });
      await insert(tx, 'grants', { org_id: s.w.org, granted_by: s.w.admin, level: 3, who_kind: 'group', group_id: group, metric_id: s.m.id });
    });
    const self = { ...s.id, personId: s.nobody };
    for (const route of ['PUT /api/metrics/:id/owners/:personId', 'DELETE /api/metrics/:id/owners/:personId'] as const)
      expect((await s.is(s.nobody)(route, self)).status).toBe(200);
    const [{ email }] = await s.w.run<{ email: string }>('SELECT email FROM persons WHERE id = $1', [s.nobody]) as [{ email: string }];
    const detail = { name: s.m.name, whoName: email, who: { kind: 'person', personId: s.nobody }, what: { metricId: s.m.id }, level: 3 };
    expect(await s.w.run(`SELECT action, detail FROM audit_log WHERE action LIKE 'grant.%' ORDER BY at`)).toEqual([
      { action: 'grant.add', detail: { ...detail, self_grant: true } },
      { action: 'grant.remove', detail },
    ]);
  });

  it('waits at most 3 seconds for a metric that is being changed', async () => {
    const s = await setup();
    const held = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const holder = t.db.asOrg(s.w.org, async (tx) => {
      await tx.query('SELECT FROM metrics WHERE id = $1 FOR UPDATE', [s.m.id]);
      locked.resolve();
      await held.promise;
    });
    await locked.promise;
    setTimeout(held.resolve, 6000);
    const res = await s.view('PUT /api/metrics/:id/follow', s.id);
    held.resolve();
    await holder;
    expect(res).toMatchObject({ status: 409, body: { error: 'conflict', message: expect.stringContaining('try again') } });
  });

  it('does not take away ownership that comes through a group or a label', async () => {
    const s = await setup();
    const [group, label] = [randomUUID(), randomUUID()];
    await t.db.asOrg(s.w.org, async (tx) => {
      await insert(tx, 'groups', { id: group, org_id: s.w.org, name: 'Growth' });
      await insert(tx, 'person_groups', { org_id: s.w.org, person_id: s.nobody, group_id: group });
      await insert(tx, 'labels', { id: label, org_id: s.w.org, name: 'growth' });
      await insert(tx, 'metric_labels', { org_id: s.w.org, metric_id: s.m.id, label_id: label });
      const grant = { org_id: s.w.org, granted_by: s.w.admin, level: 3 };
      await insert(tx, 'grants', { ...grant, who_kind: 'group', group_id: group, metric_id: s.m.id });
      await insert(tx, 'grants', { ...grant, who_kind: 'person', person_id: s.viewer, label_id: label });
    });
    for (const personId of [s.nobody, s.viewer]) {
      await s.owner('DELETE /api/metrics/:id/owners/:personId', { ...s.id, personId });
    }
    expect(await s.owners()).toEqual([s.w.owner, s.nobody, s.viewer].sort());
    // With others left, the direct owner can go.
    const self = { ...s.id, personId: s.w.owner };
    expect((await s.owner('DELETE /api/metrics/:id/owners/:personId', self)).status).toBe(200);
    expect(await s.owners()).toEqual([s.nobody, s.viewer].sort());
  });

  it('does not let an owner remove the last owner', async () => {
    const s = await setup();
    const res = await s.owner('DELETE /api/metrics/:id/owners/:personId', { ...s.id, personId: s.w.owner });
    expect(res).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(await s.owners()).toEqual([s.w.owner]);
  });

  it('does not make an owner of someone unknown, removed or from another organization', async () => {
    const s = await setup();
    const other = await setup();
    const removed = await s.w.person('removed');
    await s.w.run(`UPDATE persons SET status = 'removed' WHERE id = $1`, [removed]);
    for (const personId of [randomUUID(), other.viewer, removed]) {
      const res = await s.owner('PUT /api/metrics/:id/owners/:personId', { ...s.id, personId });
      expect(res).toEqual({ status: 404, body: { error: 'not_found' } });
    }
    expect(await s.owners()).toEqual([s.w.owner]);
  });
});

describe('days are the metric\'s own, and honest (R88)', () => {
  /** 1 every hour of the last 35 UTC days, rolled up as a fetch would, seen by someone far from UTC. */
  async function steady(zone: string) {
    const s = await setup({ grain: 'instant' });
    await s.w.run('UPDATE persons SET time_zone = $2 WHERE id = $1', [s.w.owner, zone]);
    const hours = Array.from({ length: 35 * 24 }, (_, i) => point(new Date(daysAgo(34).getTime() + i * 3_600_000), 1));
    await t.db.asOrg(s.w.org, async (tx) => {
      await tx.query(
        `INSERT INTO datapoints (org_id, metric_id, ts, value)
         SELECT app.current_org(), $1, ts, 1 FROM unnest($2::timestamptz[]) AS ts`,
        [s.m.id, hours.map((p) => p.ts)],
      );
      await rollUp(tx, s.m.id, hours.map((p) => p.ts), NOW);
    });
    return s;
  }

  it.each(['America/New_York', 'Asia/Kolkata'])('draws whole days only for a person in %s', async (zone) => {
    const s = await steady(zone);
    const home = (await s.owner('GET /api/home')).body;
    expect(home.metrics[0].spark).toEqual(Array(30).fill(24));
    const chart = (await s.owner('GET /api/metrics/:id/series', s.id)).body;
    expect(chart.points.map((p: any) => p.value)).toEqual(Array(7).fill(24));
  });

  it('marks a day that has not settled, on Home, the metric page and its chart', async () => {
    const s = await setup({ settle: 48 * 60 });
    await s.w.store(s.m.id, point(daysAgo(1), 180));
    const label = 'yesterday, early figure';
    expect((await s.owner('GET /api/home')).body.metrics[0].periodLabel).toBe(label);
    expect((await s.owner('GET /api/metrics/:id', s.id)).body.metric.periodLabel).toBe(label);
    const chart = (await s.owner('GET /api/metrics/:id/series', s.id)).body;
    expect(chart.period.label).toBe('last 7d, early figure');
  });

  it('says of every point whether it is still early (R104)', async () => {
    const s = await setup({ settle: 48 * 60 });
    await s.w.store(s.m.id, ...[4, 3, 2, 1].map((n) => point(daysAgo(n), 180)));
    const early = async (id: string, query = '') =>
      (await s.owner('GET /api/metrics/:id/series', { id }, undefined, query)).body.points.map((p: any) => p.early);
    expect(await early(s.m.id)).toEqual([false, false, true, true]);
    // An old day read before it had settled, and in raw points as in days.
    await s.w.run('UPDATE datapoints SET created_at = ts WHERE metric_id = $1 AND ts = $2', [s.m.id, daysAgo(4)]);
    for (const by of ['day', 'raw']) expect(await early(s.m.id, `?granularity=${by}`)).toEqual([true, false, true, true]);
    // A week is over seven days after it began.
    const week = await s.w.metric({ grain: 'week' });
    await s.w.store(week.id, point(daysAgo(6), 5));
    expect(await early(week.id)).toEqual([true]);
    const live = await s.w.metric({ grain: 'instant' });
    await s.w.store(live.id, point(daysAgo(1), 5));
    expect(await early(live.id, '?granularity=hour')).toEqual([false]);
  });

  it.each([
    ['GET /api/metrics/:id/series', 'metric_sources s ON', 1],
    ['GET /api/metrics/:id/series', 'AND id = $1', 2],
    ['GET /api/metrics/:id/series', 'WITH old AS', 1], // else "no data yet" beside a metric that has some
    ['GET /api/metrics/:id', 'metric_sources s ON', 1],
    ['GET /api/metrics/:id', 'FROM alerts a', 1], // else "no alerts" beside a metric that has some
    ['GET /api/metrics/:id', 'app.metric_owners', 1],
  ] as const)('%s: access that ends midway, before "%s" number %i, is a 404 (R104)', async (route, before, nth) => {
    const s = await setup();
    await s.w.store(s.m.id, point(daysAgo(1), 180));
    let seen = 0;
    const watched = (tx: Tx): Tx => ({
      query: async (sql, params) => {
        if (sql.includes(before) && ++seen === nth) await s.w.run('DELETE FROM grants WHERE person_id = $1', [s.viewer]);
        return tx.query(sql, params);
      },
    });
    const db: typeof t.db = {
      ...t.db,
      asPerson: (id, fn) => t.db.asPerson(id, (tx) => fn(watched(tx))),
      asOrg: (id, fn) => t.db.asOrg(id, (tx) => fn(watched(tx))),
    };
    const got = await client(s.w.org, s.viewer, db)(route, s.id);
    expect(seen).toBeGreaterThanOrEqual(nth);
    expect(got).toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('marks a day last read before it settled, and no other', async () => {
    const s = await setup();
    await s.w.store(s.m.id, point(daysAgo(1), 180));
    expect((await s.owner('GET /api/metrics/:id', s.id)).body.metric.periodLabel).toBe('yesterday');
    await s.w.run('UPDATE datapoints SET created_at = $2 WHERE metric_id = $1', [s.m.id, daysAgo(1)]);
    expect((await s.owner('GET /api/metrics/:id', s.id)).body.metric.periodLabel).toBe('yesterday, early figure');
  });

  it('rebuilds daily totals after a zone change, leaving days past the raw limit alone', async () => {
    const s = await setup({ grain: 'instant' });
    // 20:00Z is already the next day in Kolkata.
    const at = new Date(daysAgo(3).getTime() + 20 * 3_600_000);
    const old = daysAgo(200);
    // The two oldest days with raw values keep their totals, so there are two before the one that is rebuilt.
    const kept = [6, 5].map((n) => new Date(daysAgo(n).getTime() + 12 * 3_600_000));
    await s.w.store(s.m.id, point(kept[0]!, 1), point(kept[1]!, 2), point(at, 5));
    await t.db.asOrg(s.w.org, (tx) => rollUp(tx, s.m.id, [...kept, at], NOW));
    await s.w.run(
      `INSERT INTO rollups_daily (org_id, metric_id, day, avg, sum, last, min, max, count)
       VALUES ($1, $2, $3, 9, 9, 9, 9, 9, 1)`,
      [s.w.org, s.m.id, old.toISOString().slice(0, 10)],
    );
    await s.w.run(`UPDATE metrics SET time_zone = 'Asia/Kolkata' WHERE id = $1`, [s.m.id]);
    await t.db.asOrg(s.w.org, (tx) => rebuildRollups(tx, s.m.id, NOW));
    expect(await s.w.run('SELECT day, sum FROM rollups_daily WHERE metric_id = $1 ORDER BY day', [s.m.id])).toEqual([
      { day: old.toISOString().slice(0, 10), sum: 9 },
      { day: daysAgo(6).toISOString().slice(0, 10), sum: 1 },
      { day: daysAgo(5).toISOString().slice(0, 10), sum: 2 },
      { day: daysAgo(2).toISOString().slice(0, 10), sum: 5 },
    ]);
  });
});

describe('rebuilding totals at the raw limit', () => {
  it.each(['America/Los_Angeles', 'Asia/Kolkata'])('keeps every total at the edge after a change to %s', async (zone) => {
    const s = await setup({ grain: 'instant' });
    const hour = 3_600_000;
    // The raw limit falls at 03:00Z: before the Los Angeles day starts, after the Kolkata one.
    const now = new Date(daysAgo(0).getTime() + 3 * hour);
    const limit = now.getTime() - 90 * DAY;
    const points = Array.from({ length: 8 * 24 }, (_, i) => point(new Date(limit - 3 * DAY + i * hour), i));
    await s.w.store(s.m.id, ...points);
    await t.db.asOrg(s.w.org, (tx) => rollUp(tx, s.m.id, points.map((p) => p.ts), now));
    await s.w.run('DELETE FROM datapoints WHERE metric_id = $1 AND ts < $2', [s.m.id, new Date(limit)]);
    const totals = () =>
      s.w.run<{ day: string; sum: number }>('SELECT day, sum FROM rollups_daily WHERE metric_id = $1 ORDER BY day', [
        s.m.id,
      ]);
    const before = await totals();
    await s.w.run('UPDATE metrics SET time_zone = $2 WHERE id = $1', [s.m.id, zone]);
    await t.db.asOrg(s.w.org, (tx) => rebuildRollups(tx, s.m.id, now));
    const after = await totals();
    const raw = await s.w.run<{ day: string; sum: number }>(
      `SELECT (ts AT TIME ZONE $2)::date::text AS day, sum(value) AS sum FROM datapoints WHERE metric_id = $1
       GROUP BY 1 ORDER BY 1`,
      [s.m.id, zone],
    );
    const lastKept = raw[1]!.day;
    expect(after.filter((r) => r.day <= lastKept)).toEqual(before.filter((r) => r.day <= lastKept));
    expect(after.filter((r) => r.day > lastKept)).toEqual(raw.slice(2));
  });
});

describe('smaller things', () => {
  it('asks no more on Home for many metrics than for one', async () => {
    const queries = async (metrics: number) => {
      const s = await setup();
      for (let i = 1; i < metrics; i++) await s.w.metric({ grain: 'day' });
      const log: Query[] = [];
      const { app } = testApp({ db: spyDb(t.db, log), as: { accountId: randomUUID(), personId: s.w.owner, orgId: s.w.org } });
      expect((await app.request('/api/home')).status).toBe(200);
      return log.length;
    };
    const one = await queries(1);
    expect(await queries(6)).toBe(one);
  });

  it("puts a person's own alert on Home though they do not follow the metric", async () => {
    const s = await setup({ grain: 'instant' });
    await s.w.rule(s.m.id, { person_id: s.alerter });
    await s.w.store(s.m.id, point(NOW, 600));
    await t.db.asOrg(s.w.org, (tx) => evaluateRules(tx, s.m.id, NOW));
    const home = (await s.alert('GET /api/home')).body;
    expect(home.metrics).toEqual([]);
    expect(home.alerts).toMatchObject([{ metricId: s.m.id }]);
  });

  it('writes no audit row for a change of nothing', async () => {
    const s = await setup();
    expect((await s.owner('PATCH /api/metrics/:id', s.id, {})).status).toBe(200);
    expect(await s.audits()).toEqual([]);
  });

  it('does not wait for a fetch that is storing points', async () => {
    const s = await setup();
    let release!: () => void;
    let storing!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const under = new Promise<void>((resolve) => (storing = resolve));
    const fetch = t.db.asOrg(s.w.org, async (tx) => {
      await tx.query('INSERT INTO datapoints (org_id, metric_id, ts, value) VALUES ($1, $2, $3, 1)', [s.w.org, s.m.id, NOW]);
      storing();
      await held;
    });
    await under;
    const follow = s.view('PUT /api/metrics/:id/follow', s.id);
    const first = await Promise.race([follow, new Promise((resolve) => setTimeout(() => resolve('blocked'), 1000))]);
    release();
    await Promise.all([fetch, follow]);
    expect(first).toMatchObject({ status: 200 });
  });
});
