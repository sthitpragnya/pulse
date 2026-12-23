import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, company, type Company } from './admin.ts';
import { world, type World } from './helpers.ts';

let w: World;
let c: Company;
let junior: Awaited<ReturnType<Company['member']>>;
let ids: Record<'latency' | 'signups' | 'mrr' | 'hidden' | 'engineering' | 'finance', string>;
beforeAll(async () => {
  w = await world();
  c = await company(w);
  junior = await c.member();
  const engineering = await c.group('Engineering', junior.person);
  const latency = await c.metric('Latency');
  const signups = await c.metric('Signups');
  const mrr = await c.metric('MRR');
  const hidden = await c.metric('Margin');
  const team = await c.label('team:engineering');
  const finance = await c.label('restricted:finance', true);
  await c.tag(latency, team);
  await c.tag(mrr, finance);
  await c.tag(mrr, team); // the group reaches the label, not the restricted metric
  await c.grant({ who_kind: 'group', group_id: engineering, label_id: team });
  await c.grant({ who_kind: 'everyone', metric_id: signups });
  ids = { latency, signups, mrr, hidden, engineering, finance };
});
afterAll(() => w?.t.drop());

const mine = async (b: Company['b']) => (await call(b, 'GET /api/me/access')).metrics;
const about = async (personId: string) => (await call(c.b, 'GET /api/admin/people/:id/access', { id: personId })).metrics;

describe('why someone sees a metric', () => {
  it('names the group or everyone, with who granted it and when', async () => {
    const metrics = await mine(junior.b);
    expect(metrics.map((m) => m.name).sort()).toEqual(['Latency', 'Signups']);
    const latency = metrics.find((m) => m.metricId === ids.latency)!;
    expect(latency.level).toBe(1);
    expect(latency.reasons).toEqual([
      { via: expect.stringMatching(/^via Engineering group\b.*team:engineering/), level: 1, grantedBy: 'Priya', grantedAt: expect.any(String) },
    ]);
    expect(metrics.find((m) => m.metricId === ids.signups)!.reasons).toEqual([
      { via: 'via everyone', level: 1, grantedBy: 'Priya', grantedAt: expect.any(String) },
    ]);
  });

  it('says "granted by Priya, 12 Dec" for a direct grant, and lists several reasons at once', async () => {
    const u = await c.member();
    const metric = await c.metric('Errors');
    const label = await c.label('errors');
    await c.tag(metric, label);
    const group = await c.group('Support', u.person);
    const at = '2026-12-12T12:00:00.000Z';
    await c.grant({ who_kind: 'person', person_id: u.person, metric_id: metric, level: 3, created_at: at });
    await c.grant({ who_kind: 'group', group_id: group, metric_id: metric, level: 2 });
    await c.grant({ who_kind: 'group', group_id: group, label_id: label, level: 1 });
    await c.grant({ who_kind: 'everyone', metric_id: metric, level: 1 });
    const [seen, ...rest] = (await mine(u.b)).filter((m) => m.metricId === metric);
    expect(rest).toEqual([]);
    expect(seen!.level).toBe(3);
    expect(seen!.reasons).toHaveLength(4);
    expect(seen!.reasons).toContainEqual({ via: 'granted by Priya, 12 Dec', level: 3, grantedBy: 'Priya', grantedAt: at });
    expect(seen!.reasons.map((r) => [r.level, r.via.replace(/,.*/, '')]).sort()).toEqual([
      [1, 'via Support group'],
      [1, 'via everyone'],
      [2, 'via Support group'],
      [3, 'granted by Priya'],
    ]);
    // An admin is told the same.
    const forAdmin = (await about(u.person)).find((m) => m.metricId === metric);
    expect(forAdmin).toEqual(seen);
    expect(await about(junior.person)).toEqual(await mine(junior.b));
  });

  it('is nothing for an admin without a grant, though everyone’s grants are theirs too', async () => {
    const org = await company(w);
    await org.metric('Secret');
    expect(await mine(org.b)).toEqual([]);
    expect((await call(org.b, 'GET /api/admin/people/:id/access', { id: org.person })).metrics).toEqual([]);
    const granted = (await mine(c.b)).map((m) => m.metricId); // c's admin has no grant of their own
    expect(granted).toContain(ids.signups);
    for (const id of [ids.latency, ids.mrr, ids.hidden]) expect(granted).not.toContain(id);
  });

  it('tells a non-admin nothing about restricted or unseen metrics', async () => {
    const text = await (await junior.b.get('/api/me/access')).text();
    for (const secret of ['MRR', 'Margin', 'restricted:finance', ids.mrr, ids.hidden, ids.finance]) {
      expect(text).not.toContain(secret);
    }
    expect((await junior.b.get(`/api/admin/people/${junior.person}/access`)).status).toBe(403);
  });

  it('shows a restricted metric to the person it was granted to by name', async () => {
    const rev = await c.member();
    await c.grant({ who_kind: 'person', person_id: rev.person, metric_id: ids.mrr, level: 3 });
    expect((await mine(rev.b)).find((m) => m.metricId === ids.mrr)).toMatchObject({ name: 'MRR', level: 3 });
  });

  it('leaves out an archived metric', async () => {
    const u = await c.member();
    const metric = await c.metric('Retired');
    await c.grant({ who_kind: 'person', person_id: u.person, metric_id: metric });
    await w.inOrg(c.org, 'UPDATE metrics SET archived_at = now() WHERE id = $1', [metric]);
    expect((await mine(u.b)).map((m) => m.name)).not.toContain('Retired');
    expect((await about(u.person)).map((m) => m.name)).not.toContain('Retired');
  });

  it('answers for the organization in use only', async () => {
    const other = await company(w);
    const theirs = await other.metric('Elsewhere');
    const there = await w.member(other.org, junior.id, junior.email);
    await other.grant({ who_kind: 'person', person_id: there, metric_id: theirs });
    expect((await mine(junior.b)).map((m) => m.metricId)).not.toContain(theirs);
    await junior.b.post('/auth/switch-org', { orgId: other.org });
    expect((await mine(junior.b)).map((m) => m.metricId)).toEqual([theirs]);
  });
});
