// app.access about one metric (R97): the same answer as about all of them, and cheap.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Tx } from '../../src/lib/db.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { createOrg } from '../helpers/seed.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

/** `n` active people u1 to un, groups g1 to g`groups` and metrics m1 to m`metrics`. */
async function fill(name: string, n: number, groups: number, metrics: number) {
  const { org, admin } = await createOrg(t.db, name, `${name}@a.test`);
  await ownerQuery(
    t.ownerUrl,
    `INSERT INTO accounts (email, name, email_verified_at) SELECT '${name}-u' || i || '@a.test', 'u' || i, now() FROM generate_series(1, ${n}) i;
     INSERT INTO persons (org_id, account_id, email, name, status)
       SELECT '${org}', id, email, name, 'active' FROM accounts WHERE email LIKE '${name}-u%';
     INSERT INTO groups (org_id, name) SELECT '${org}', 'g' || i FROM generate_series(1, ${groups}) i;
     INSERT INTO metrics (org_id, slug, name, unit, grain, rollup)
       SELECT '${org}', 'm' || i, 'm' || i, 'count', 'day', 'sum' FROM generate_series(1, ${metrics}) i;`,
  );
  return { org, admin };
}

it('equals access to everything filtered to the metric, for random grants', async () => {
  const { org, admin } = await fill('random', 20, 5, 15);
  await fill('other', 2, 1, 1);
  await ownerQuery(
    t.ownerUrl,
    `INSERT INTO labels (org_id, name) SELECT '${org}', 'l' || i FROM generate_series(1, 6) i;
     INSERT INTO metric_labels (org_id, metric_id, label_id)
       SELECT '${org}', m.id, l.id FROM metrics m, labels l WHERE m.org_id = '${org}' AND l.org_id = '${org}' AND random() < 0.2;
     INSERT INTO person_groups (org_id, person_id, group_id)
       SELECT '${org}', p.id, g.id FROM persons p, groups g WHERE p.org_id = '${org}' AND g.org_id = '${org}' AND random() < 0.3;
     INSERT INTO grants (org_id, who_kind, person_id, group_id, metric_id, label_id, level, granted_by)
       SELECT '${org}', w.kind, w.person, w.grp, x.metric, x.label, CASE w.kind WHEN 'everyone' THEN 1 ELSE 1 + floor(random() * 3) END, '${admin}'
       FROM (SELECT 'person' AS kind, id AS person, NULL::uuid AS grp FROM persons WHERE org_id = '${org}'
             UNION ALL SELECT 'group', NULL, id FROM groups WHERE org_id = '${org}'
             UNION ALL SELECT 'everyone', NULL, NULL) w,
            (SELECT id AS metric, NULL::uuid AS label FROM metrics WHERE org_id = '${org}'
             UNION ALL SELECT NULL, id FROM labels WHERE org_id = '${org}') x
       WHERE random() < 0.12;
     -- Labels no group or everyone grant names may be restricted; one more is, whatever the draw.
     INSERT INTO labels (org_id, name, restricted) VALUES ('${org}', 'secret', true);
     UPDATE labels l SET restricted = true WHERE org_id = '${org}'
       AND NOT EXISTS (SELECT FROM grants g WHERE g.label_id = l.id AND g.who_kind <> 'person');
     INSERT INTO metric_labels (org_id, metric_id, label_id)
       SELECT '${org}', m.id, l.id FROM metrics m, labels l WHERE m.org_id = '${org}' AND m.name IN ('m1', 'm2', 'm3') AND l.name = 'secret';
     UPDATE metrics SET archived_at = now() WHERE org_id = '${org}' AND name IN ('m3', 'm4');
     UPDATE persons SET status = 'invited' WHERE org_id = '${org}' AND name = 'u1'`,
  );
  const { rows: people } = await ownerQuery(t.ownerUrl, 'SELECT id, name, org_id FROM persons');
  const { rows: metrics } = await ownerQuery(t.ownerUrl, 'SELECT id FROM metrics');

  const compare = async (tx: Tx) => {
    let reached = 0;
    for (const person of people) {
      const all = await tx.query<{ metric_id: string; level: number }>('SELECT * FROM app.access($1) ORDER BY grant_id', [person.id]);
      reached += all.length;
      for (const { id } of metrics) {
        const one = await tx.query('SELECT * FROM app.access($1, $2) ORDER BY grant_id', [person.id, id]);
        const expected = all.filter((a) => a.metric_id === id);
        expect(one).toEqual(expected);
        const [row] = await tx.query<{ level: number }>('SELECT app.effective_level($1, $2) AS level', [person.id, id]);
        expect(row!.level).toBe(Math.max(0, ...expected.map((a) => a.level)));
      }
      expect(await tx.query('SELECT app.effective_level($1, NULL) AS level', [person.id])).toEqual([{ level: 0 }]);
    }
    for (const { id } of metrics) {
      const owners = await tx.query<{ id: string }>('SELECT o AS id FROM app.metric_owners($1) o', [id]);
      const expected = [];
      for (const person of people) {
        const rows = await tx.query('SELECT FROM app.access($1) WHERE metric_id = $2 AND level = 3', [person.id, id]);
        if (rows.length) expected.push(person.id);
      }
      expect(owners.map((o) => o.id).sort()).toEqual(expected.sort());
    }
    return reached;
  };
  expect(await t.db.asOrg(org, compare)).toBeGreaterThan(40);
  expect(await t.db.asPerson(admin, compare)).toBeGreaterThan(40);
  const u2 = people.find((p) => p.name === 'u2' && p.org_id === org)!.id;
  await t.db.asPerson(u2, compare);
});

it('stays cheap for a metric owned by hundreds, and next to thousands of other grants', async () => {
  const { org, admin } = await fill('big', 300, 60, 300);
  await ownerQuery(
    t.ownerUrl,
    `INSERT INTO person_groups (org_id, person_id, group_id)
       SELECT '${org}', p.id, g.id FROM persons p, groups g
       WHERE p.org_id = '${org}' AND p.name <> 'big@a.test' AND g.org_id = '${org}' AND (g.name = 'g1' OR random() < 0.05);
     INSERT INTO grants (org_id, who_kind, person_id, metric_id, level, granted_by)
       SELECT '${org}', 'person', p.id, m.id, 3, '${admin}' FROM persons p, metrics m
       WHERE p.org_id = '${org}' AND p.name <> 'big@a.test' AND m.org_id = '${org}' AND m.name <> 'm1' AND random() < 0.03;
     INSERT INTO grants (org_id, who_kind, group_id, metric_id, level, granted_by)
       SELECT '${org}', 'group', g.id, m.id, 3, '${admin}' FROM groups g, metrics m
       WHERE g.org_id = '${org}' AND m.org_id = '${org}' AND g.name = 'g1' AND m.name = 'm1'`,
  );
  await t.db.asOrg(org, async (tx) => {
    // Takes about 0.05 seconds each; without the narrowing, many. The limit allows for a slow, busy machine.
    await tx.query("SET LOCAL statement_timeout = '2s'");
    const owners = (name: string) => tx.query('SELECT app.metric_owners(id) FROM metrics WHERE name = $1', [name]);
    expect(await owners('m1')).toHaveLength(300);
    expect((await owners('m2')).length).toBeLessThan(100);
  });
});
