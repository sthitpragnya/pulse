// Fixtures for the admin-route tests (Task 5), on top of helpers.ts.
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { api } from '../../src/contracts/api.ts';
import type { z } from 'zod';
import { insert } from '../helpers/seed.ts';
import { uniqueEmail, type Browser, type World } from './helpers.ts';

type Out<R extends keyof typeof api> = z.infer<(typeof api)[R]['response']>;

/** Calls a route, expects 200, and holds the body to the route's closed response schema. */
export async function call<R extends keyof typeof api>(
  b: Browser,
  route: R,
  { id, body = {}, query = '' }: { id?: string; body?: unknown; query?: string } = {},
): Promise<Out<R>> {
  const [method, path] = route.split(' ') as [string, string];
  const res = await b.req(method, path.replace(':id', id ?? '') + query, method === 'GET' ? {} : { body });
  const json = await res.json().catch(() => null);
  expect([res.status, json], `${method} ${path}`).toEqual([200, expect.anything()]);
  return api[route].response.parse(json) as Out<R>;
}

/** Every /api/admin route Access owns, against the given ids. */
export function adminRoutes(ids: { person: string; group: string; grant: string; label: string; metric: string }) {
  return [
    ['GET', `/api/admin/people/${ids.person}/access`],
    ['GET', '/api/admin/people'],
    ['POST', '/api/admin/people', { email: uniqueEmail() }],
    ['PATCH', `/api/admin/people/${ids.person}`, { isAdmin: true }],
    ['DELETE', `/api/admin/people/${ids.person}`, {}],
    ['GET', '/api/admin/groups'],
    ['POST', '/api/admin/groups', { name: `g ${randomUUID()}` }],
    ['PATCH', `/api/admin/groups/${ids.group}`, { name: `g ${randomUUID()}` }],
    ['DELETE', `/api/admin/groups/${ids.group}`, {}],
    ['GET', '/api/admin/grants'],
    ['POST', '/api/admin/grants', { who: { kind: 'everyone' }, what: { metricId: ids.metric }, level: 2 }],
    ['DELETE', `/api/admin/grants/${ids.grant}`, {}],
    ['GET', '/api/admin/labels'],
    ['POST', '/api/admin/labels', { name: `l ${randomUUID()}`, restricted: false }],
    ['PATCH', `/api/admin/labels/${ids.label}`, { name: `l ${randomUUID()}` }],
    ['DELETE', `/api/admin/labels/${ids.label}`, {}],
    ['GET', '/api/admin/audit'],
    ['PATCH', '/api/admin/settings', { aiEnabled: false }],
  ] as [string, string, object?][];
}

/** An organization whose admin is called Priya, with ways to fill it. */
export async function company(w: World) {
  const admin = await w.org();
  await w.inOrg(admin.org, 'UPDATE persons SET name = $2 WHERE id = $1', [admin.person, 'Priya']);

  async function member(isAdmin = false) {
    const u = await w.user();
    const person = await w.member(admin.org, u.id, u.email);
    if (isAdmin) await w.inOrg(admin.org, 'UPDATE persons SET is_admin = true WHERE id = $1', [person]);
    expect((await u.b.post('/auth/switch-org', { orgId: admin.org })).status).toBe(200);
    return { ...u, person, org: admin.org };
  }
  const row = async (table: string, values: Record<string, unknown>) => {
    const id = randomUUID();
    await w.t.db.asOrg(admin.org, (tx) => insert(tx, table, { id, org_id: admin.org, ...values }));
    return id;
  };
  const metric = (name: string) =>
    row('metrics', { slug: `${name.toLowerCase()}-${randomUUID()}`, name, unit: 'count', grain: 'day', rollup: 'sum' });
  const label = (name: string, restricted = false) => row('labels', { name, restricted });
  const group = async (name: string, ...members: string[]) => {
    const id = await row('groups', { name });
    for (const person_id of members) {
      await w.t.db.asOrg(admin.org, (tx) => insert(tx, 'person_groups', { org_id: admin.org, person_id, group_id: id }));
    }
    return id;
  };
  const grant = (values: Record<string, unknown>) => row('grants', { granted_by: admin.person, level: 1, ...values });
  const tag = (metric_id: string, label_id: string) =>
    w.t.db.asOrg(admin.org, (tx) => insert(tx, 'metric_labels', { org_id: admin.org, metric_id, label_id }));
  const untag = (metricId: string, labelId: string) =>
    w.inOrg(admin.org, 'DELETE FROM metric_labels WHERE metric_id = $1 AND label_id = $2', [metricId, labelId]);

  /** Everything an admin route may change. */
  const state = async () =>
    Object.fromEntries(
      await Promise.all(
        (
          [
            ['persons', 'id'],
            ['groups', 'id'],
            ['person_groups', 'person_id, group_id'],
            ['grants', 'id'],
            ['labels', 'id'],
            ['app_settings', 'org_id'],
          ] as const
        ).map(async ([t, order]) => [t, await w.inOrg(admin.org, `SELECT * FROM ${t} ORDER BY ${order}`)] as const),
      ),
    );
  const audits = async () =>
    w.inOrg<{ id: string; actor_person_id: string; action: string; target: string; detail: Record<string, any> }>(
      admin.org,
      'SELECT id, actor_person_id, action, target, detail FROM audit_log',
    );
  /** Runs `run` and returns the one entry it wrote. */
  async function audited<T>(run: () => Promise<T>) {
    const before = new Set((await audits()).map((a) => a.id));
    const result = await run();
    const added = (await audits()).filter((a) => !before.has(a.id));
    expect(added).toHaveLength(1);
    return { result, entry: added[0]! };
  }

  return { ...admin, member, metric, label, group, grant, tag, untag, state, audits, audited };
}
export type Company = Awaited<ReturnType<typeof company>>;

/** The metrics a person is told they see, by id. */
export async function sees(b: Browser) {
  const { metrics } = await call(b, 'GET /api/me/access');
  return Object.fromEntries(metrics.map((m) => [m.metricId, m.level]));
}
