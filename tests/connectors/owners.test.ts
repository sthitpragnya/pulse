// R98: `hasOwner` says what app.metric_owners says, in one query for all metrics.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadEnv } from '../../src/lib/env.ts';
import { testApp } from '../helpers/app.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { createOrg } from '../helpers/seed.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused', PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY });

async function company(name: string) {
  const { org, admin } = await createOrg(t.db, name, `${name}@a.test`);
  const sql = (text: string) => ownerQuery(t.ownerUrl, text.replaceAll(':org', `'${org}'`).replaceAll(':admin', `'${admin}'`));
  const { app } = testApp({ as: { accountId: admin, personId: admin, orgId: org }, db: t.db, env });
  const list = async () => {
    const res = await app.request('/api/admin/metrics');
    expect(res.status).toBe(200);
    return ((await res.json()) as { metrics: { id: string; name: string; hasOwner: boolean }[] }).metrics;
  };
  return { org, sql, list };
}
const metrics = (names: string) =>
  `INSERT INTO metrics (org_id, slug, name, unit, grain, rollup) SELECT :org, n, n, 'count', 'day', 'sum' FROM ${names} AS s(n);`;
/** An Own grant, each side found by its name. */
const own = (who: 'person' | 'group', name: string, what: 'metric' | 'label', on: string, level = 3) =>
  `INSERT INTO grants (org_id, who_kind, ${who}_id, ${what}_id, level, granted_by)
   SELECT :org, '${who}', w.id, x.id, ${level}, :admin FROM ${who}s w, ${what}s x
   WHERE w.org_id = :org AND x.org_id = :org AND w.name = '${name}' AND x.name = '${on}';`;
const tag = (metric: string, label: string) =>
  `INSERT INTO metric_labels (org_id, metric_id, label_id) SELECT :org, m.id, l.id FROM metrics m, labels l
   WHERE m.org_id = :org AND l.org_id = :org AND m.name = '${metric}' AND l.name = '${label}';`;

it('is true for an owner by name, group or label, and false where nobody can own it', async () => {
  const c = await company('small');
  const names = ['none', 'viewed', 'named', 'invited', 'grouped', 'emptygroup', 'labelled', 'grouplabel', 'restricted', 'archived'];
  await c.sql(
    `INSERT INTO accounts (email, name, email_verified_at) VALUES ('ann@a.test', 'ann', now());
     INSERT INTO persons (org_id, account_id, email, name, status) SELECT :org, id, email, name, 'active' FROM accounts WHERE name = 'ann';
     INSERT INTO persons (org_id, email, name, status) SELECT :org, 'bob' || i || '@a.test', 'bob' || i, 'invited' FROM generate_series(1, 9) i;
     INSERT INTO groups (org_id, name) VALUES (:org, 'team'), (:org, 'empty');
     INSERT INTO person_groups (org_id, person_id, group_id)
       SELECT :org, p.id, g.id FROM persons p, groups g WHERE g.name = 'team' AND p.name ~ '^(ann|bob)';
     INSERT INTO labels (org_id, name, restricted) VALUES (:org, 'plain', false), (:org, 'shared', false), (:org, 'secret', true);` +
      metrics(`unnest(ARRAY['${names.join("','")}'])`) +
      own('person', 'ann', 'metric', 'viewed', 2) + own('person', 'ann', 'metric', 'named') +
      own('person', 'bob1', 'metric', 'invited') + own('group', 'team', 'metric', 'grouped') +
      own('group', 'empty', 'metric', 'emptygroup') + own('person', 'ann', 'label', 'plain') + tag('labelled', 'plain') +
      own('group', 'team', 'label', 'shared') + tag('grouplabel', 'shared') +
      own('group', 'team', 'metric', 'restricted') + tag('restricted', 'secret') + own('person', 'ann', 'metric', 'archived') +
      `UPDATE metrics SET archived_at = now() WHERE name = 'archived'`,
  );
  const listed = await c.list();
  expect(listed.filter((m) => m.hasOwner).map((m) => m.name)).toEqual(['grouped', 'grouplabel', 'labelled', 'named']);
  await t.db.asOrg(c.org, async (tx) => {
    for (const m of listed) {
      const owners = await tx.query('SELECT app.metric_owners($1)', [m.id]);
      expect(m.hasOwner, m.name).toBe(owners.length > 0);
    }
  });
});

it('stays fast for 500 metrics and 500 people, also when a group of 500 owns them all', async () => {
  const c = await company('big');
  await c.sql(
    `INSERT INTO accounts (email, name, email_verified_at) SELECT 'big-u' || i || '@a.test', 'u' || i, now() FROM generate_series(1, 500) i;
     INSERT INTO persons (org_id, account_id, email, name, status)
       SELECT :org, id, email, name, 'active' FROM accounts WHERE email LIKE 'big-u%';
     INSERT INTO groups (org_id, name) VALUES (:org, 'all');
     INSERT INTO person_groups (org_id, person_id, group_id)
       SELECT :org, p.id, g.id FROM persons p, groups g WHERE p.org_id = :org AND g.org_id = :org;` +
      metrics(`(SELECT 'm' || i AS n FROM generate_series(1, 500) i)`) +
      `INSERT INTO grants (org_id, who_kind, group_id, metric_id, level, granted_by)
         SELECT :org, 'group', g.id, m.id, 3, :admin FROM groups g, metrics m WHERE g.org_id = :org AND m.org_id = :org`,
  );
  const started = performance.now();
  const listed = await c.list();
  // About 0.1 seconds, against 15 with app.metric_owners for each. The limit allows for a slow, busy machine.
  expect(performance.now() - started).toBeLessThan(3000);
  expect(listed).toHaveLength(500);
  expect(listed.every((m) => m.hasOwner)).toBe(true);
});
