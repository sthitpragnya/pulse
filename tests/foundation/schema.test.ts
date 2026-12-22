import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { orgTables, shortName } from '../helpers/catalog.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { insert, seedPersonas, type Personas } from '../helpers/seed.ts';

let t: TestDb;
let p: Personas;

beforeAll(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  p = await seedPersonas(t.db);
});
afterAll(async () => {
  await t?.drop();
});

const asOrg = (sql: string, params?: unknown[]) => t.db.asOrg(p.org, (tx) => tx.query(sql, params));
const add = (table: string, row: Record<string, unknown>) =>
  t.db.asOrg(p.org, (tx) => insert(tx, table, { org_id: p.org, ...row }));

type DbError = { code: string; message: string; detail?: string; hint?: string };
/** The database said no, as opposed to the statement naming something that does not exist. */
async function refused(attempt: Promise<unknown>): Promise<DbError> {
  const error = await attempt.then(
    () => null,
    (e: DbError) => e,
  );
  expect(error, 'was accepted').not.toBeNull();
  expect(['42P01', '42703', '42883', '42601', '3F000'], error!.message).not.toContain(error!.code);
  return error!;
}

const ALL_TABLES = [
  'alerts', 'app_settings', 'ask_log', 'audit_log', 'connections', 'datapoints', 'grants', 'groups', 'labels',
  'metric_labels', 'metric_sources', 'metrics', 'orgs', 'outbox', 'person_groups', 'persons', 'rollups_daily',
  'rules', 'slack_events', 'slack_identities', 'slack_workspaces', 'subscriptions',
];

describe('catalog', () => {
  it('gives every table an org_id, except the account tables', async () => {
    const tenant = await orgTables(t.ownerUrl);
    expect(tenant.map(shortName)).toEqual(expect.arrayContaining(ALL_TABLES));
    const { rows } = await ownerQuery(
      t.ownerUrl,
      `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relname FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema')`,
    );
    const names = new Set(tenant.map((x) => x.name));
    expect(rows.filter((r) => !names.has(r.name)).map((r) => r.relname).sort()).toEqual([
      'account_tokens', 'accounts', 'schema_migrations', 'sessions',
    ]);
  });

  it('enables row security on every org_id table', async () => {
    const tenant = await orgTables(t.ownerUrl);
    expect(tenant.length).toBeGreaterThanOrEqual(ALL_TABLES.length);
    for (const { name } of tenant) {
      const { rows } = await ownerQuery(t.ownerUrl, `SELECT relrowsecurity FROM pg_class WHERE oid = '${name}'::regclass`);
      expect(rows[0].relrowsecurity, name).toBe(true);
    }
  });

  it('lets PUBLIC execute nothing in app, and fixes search_path in every SECURITY DEFINER function', async () => {
    const { rows } = await ownerQuery(
      t.ownerUrl,
      `SELECT p.proname FROM pg_proc p
       WHERE p.pronamespace = 'app'::regnamespace AND (
         EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0)
         OR p.prosecdef AND NOT coalesce(p.proconfig::text LIKE '%search_path=%', false))`,
    );
    expect(rows).toEqual([]);
  });

  it('gives pulse_user no right but SELECT', async () => {
    const { rows } = await ownerQuery(
      t.ownerUrl,
      `SELECT table_name, privilege_type FROM information_schema.column_privileges
       WHERE grantee IN ('pulse_user', 'PUBLIC') AND table_schema = 'public' AND privilege_type <> 'SELECT'
       UNION ALL
       SELECT table_name, privilege_type FROM information_schema.table_privileges
       WHERE grantee IN ('pulse_user', 'PUBLIC') AND table_schema = 'public' AND privilege_type <> 'SELECT'`,
    );
    expect(rows).toEqual([]);
  });

  it('includes org_id in every foreign key between org_id tables', async () => {
    const tenant = await orgTables(t.ownerUrl);
    const values = tenant.map((x) => `('${x.name}'::regclass, '${x.key}')`).join(', ');
    const { rows } = await ownerQuery(
      t.ownerUrl,
      `WITH tenant(rel, key) AS (VALUES ${values})
       SELECT con.conname, EXISTS (
           SELECT FROM unnest(con.conkey, con.confkey) AS pair(mine, theirs)
           JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = pair.mine AND a.attname = f.key
           JOIN pg_attribute b ON b.attrelid = con.confrelid AND b.attnum = pair.theirs AND b.attname = r.key
         ) AS ok
       FROM pg_constraint con
       JOIN tenant f ON f.rel = con.conrelid
       JOIN tenant r ON r.rel = con.confrelid
       WHERE con.contype = 'f'`,
    );
    expect(rows.length).toBeGreaterThan(10);
    expect(rows.filter((r) => !r.ok).map((r) => r.conname)).toEqual([]);
  });
});

describe('constraints', () => {
  it('keeps the audit log append-only', async () => {
    const read = () => asOrg('SELECT action, target, detail FROM audit_log ORDER BY action, target');
    const before = await read();
    expect(before.length).toBeGreaterThan(0);
    for (const sql of [`UPDATE audit_log SET action = 'changed'`, 'DELETE FROM audit_log', 'TRUNCATE audit_log']) {
      await refused(asOrg(sql));
      await refused(t.db.asPlatform((tx) => tx.query(sql)));
    }
    expect(await read()).toEqual(before);
  });

  it('blocks audit changes by trigger too, even for the table owner', async () => {
    for (const sql of [`UPDATE audit_log SET action = 'changed'`, 'DELETE FROM audit_log', 'TRUNCATE audit_log']) {
      await expect(ownerQuery(t.ownerUrl, sql), sql).rejects.toThrow('append-only');
    }
  });

  it('allows one firing alert per rule', async () => {
    const alert = (rule: string, state: string) =>
      add('alerts', { rule_id: rule, state, fired_at: new Date(), value: 1 });
    await expect(alert(p.mrrRule, 'firing')).rejects.toMatchObject({ code: '23505' });
    await alert(p.mrrRule, 'resolved');
    await alert(p.latencyRule, 'firing');
  });

  it('rejects an everyone grant at level 3', async () => {
    const grant = (level: number) =>
      add('grants', { who_kind: 'everyone', metric_id: p.latency, level, granted_by: p.priya });
    await expect(grant(3)).rejects.toMatchObject({ code: '23514' });
    await grant(2);
  });

  it('rejects a group or everyone grant on a restricted label', async () => {
    const grant = (who: Record<string, unknown>) =>
      add('grants', { label_id: p.financeLabel, level: 1, granted_by: p.priya, ...who });
    await refused(grant({ who_kind: 'group', group_id: p.engineering }));
    await refused(grant({ who_kind: 'everyone' }));
    await grant({ who_kind: 'person', person_id: p.junior });
  });

  it('keeps a group grant and a restriction made at the same time from both succeeding', async () => {
    const grant = `INSERT INTO grants (org_id, who_kind, group_id, label_id, level, granted_by)
      VALUES ('${p.org}', 'group', '${p.product}', '${p.companyLabel}', 1, '${p.priya}')`;
    const restrict = `UPDATE labels SET restricted = true WHERE id = '${p.companyLabel}'`;
    for (const [first, second] of [[grant, restrict], [restrict, grant]] as const) {
      let late: Promise<unknown> = Promise.resolve();
      await t.db.asOrg(p.org, async (tx) => {
        await tx.query(first);
        late = asOrg(second).then(() => 'accepted', (e: DbError) => e.code);
        // Long enough for the second to run while the first is still uncommitted.
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(await late).toBe('23514');
      await asOrg('DELETE FROM grants WHERE label_id = $1', [p.companyLabel]);
    }
  });

  it('rejects restricting a label that has group or everyone grants, naming them', async () => {
    const label = randomUUID();
    await add('labels', { id: label, name: 'ops' });
    const grants: [string, string][] = [];
    for (const name of ['Night Shift', 'Day Shift']) {
      const group = randomUUID();
      const grant = randomUUID();
      await add('groups', { id: group, name });
      await add('grants', { id: grant, who_kind: 'group', group_id: group, label_id: label, level: 1, granted_by: p.priya });
      grants.push([grant, name]);
    }
    const restrict = () => asOrg('UPDATE labels SET restricted = true WHERE id = $1', [label]);
    const error = await refused(restrict());
    const said = `${error.message} ${error.detail ?? ''} ${error.hint ?? ''}`;
    for (const [id, name] of grants) expect(said.includes(id) || said.includes(name), said).toBe(true);
    expect(await asOrg('SELECT restricted FROM labels WHERE id = $1', [label])).toEqual([{ restricted: false }]);

    await asOrg('DELETE FROM grants WHERE label_id = $1', [label]);
    await restrict();
    expect(await asOrg('SELECT restricted FROM labels WHERE id = $1', [label])).toEqual([{ restricted: true }]);
  });
});
