import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { orgTables, shortName } from '../helpers/catalog.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { createAccount, insert, seedPersonas, type Personas } from '../helpers/seed.ts';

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
  it('gives every table an org_id, except the account and sign-in attempt tables', async () => {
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
      'account_tokens', 'accounts', 'auth_attempts', 'schema_migrations', 'sessions',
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

  it('lets exactly these roles execute each app function', async () => {
    // Written from the brief and rulings. Access questions: a person (asPerson) and background work (asOrg, R4,
    // R14). create_org: the platform only (R3). The admin lists: a signed-in admin only. Triggers and the
    // migration helper: nobody.
    const asking = ['pulse_user', 'pulse_org'];
    const expected: Record<string, string[]> = {
      access: asking,
      current_org: asking,
      current_person: asking,
      effective_level: asking,
      is_admin: asking,
      metric_owners: asking,
      create_org: ['pulse_platform'],
      admin_ask_log: ['pulse_user'],
      admin_metrics: ['pulse_user'],
      clear_removed_person: [],
      lock_org: [],
      protect: [],
      refuse_audit_change: [],
      refuse_grant_on_restricted_label: [],
      refuse_losing_last_admin: [],
      refuse_restricting_shared_label: [],
      refuse_unknown_time_zone: [],
    };
    const { rows } = await ownerQuery(
      t.ownerUrl,
      `SELECT p.proname AS name, coalesce(array_agg(r.rolname::text ORDER BY r.rolname)
         FILTER (WHERE has_function_privilege(r.oid, p.oid, 'EXECUTE')), '{}') AS roles
       FROM pg_proc p CROSS JOIN pg_roles r
       WHERE p.pronamespace = 'app'::regnamespace
         AND r.rolname IN ('pulse_app', 'pulse_user', 'pulse_org', 'pulse_platform')
       GROUP BY p.oid, p.proname`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.name, r.roles]))).toEqual(
      Object.fromEntries(Object.entries(expected).map(([name, roles]) => [name, [...roles].sort()])),
    );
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

// Every column of every table, as the brief and rulings give them. A new table or column must be added here,
// with who may use it.
const COLUMNS: Record<string, string> = {
  accounts: 'id email name password_hash google_sub email_verified_at created_at',
  account_tokens: 'id token_hash account_id purpose expires_at used_at created_at',
  sessions: 'id token_hash account_id person_id expires_at created_at',
  schema_migrations: 'name applied_at',
  auth_attempts: 'kind key_hash created_at',
  orgs: 'id name created_at',
  persons:
    'id org_id account_id email name status is_admin invite_token_hash invite_expires_at time_zone digest_time created_at',
  groups: 'id org_id name created_at',
  person_groups: 'org_id person_id group_id created_at',
  metrics:
    'id org_id slug name description unit grain rollup time_zone settle_minutes synonyms source_url archived_at created_at',
  labels: 'id org_id name restricted created_at',
  metric_labels: 'org_id metric_id label_id created_at',
  grants: 'id org_id who_kind person_id group_id metric_id label_id level granted_by created_at',
  audit_log: 'id org_id actor_person_id action target detail at created_at',
  app_settings: 'org_id ai_enabled ai_monthly_cap_usd created_at',
  connections: 'id org_id kind name credentials_encrypted status status_reason created_at',
  metric_sources:
    'id org_id metric_id connection_id config cadence_seconds next_run_at lease_until last_success_at last_error consecutive_failures paused_reason created_at',
  datapoints: 'org_id metric_id ts value created_at',
  rollups_daily: 'org_id metric_id day avg sum last min max count created_at',
  rules: 'id org_id metric_id person_id kind op threshold for_minutes stale_minutes created_at',
  alerts: 'id org_id rule_id state fired_at resolved_at value op threshold stale_minutes created_at',
  subscriptions: 'id org_id person_id metric_id created_at',
  outbox:
    'id org_id kind person_id payload dedupe_key not_before status attempts claimed_at slack_channel slack_ts created_at',
  slack_workspaces: 'id org_id team_id name bot_token_encrypted installed_by removed_at created_at',
  slack_identities: 'id org_id team_id slack_user_id person_id checked_at link_prompted_at created_at',
  slack_events: 'event_id org_id received_at created_at',
  ask_log:
    'id org_id person_id surface question interpretation tool_calls metric_ids reply fallback_used cost_usd at created_at',
};

/** '*' is every column listed above. DELETE is a right on the whole table. */
type Rights = Record<string, Partial<Record<'SELECT' | 'INSERT' | 'UPDATE', string>> & { DELETE?: true }>;
const each = (tables: string, rights: Rights[string]): Rights =>
  Object.fromEntries(tables.split(' ').map((table) => [table, rights]));
const read = { SELECT: '*' };
const all = { SELECT: '*', INSERT: '*', UPDATE: '*', DELETE: true } as const;

const RIGHTS: Record<string, Rights> = {
  pulse_app: {},
  // SELECT only: no secret hash, no credentials, no source config or error text, nothing on Slack.
  pulse_user: {
    ...each(
      'orgs groups person_groups metrics labels metric_labels grants audit_log datapoints rollups_daily rules alerts subscriptions outbox ask_log',
      read,
    ),
    persons: {
      SELECT: 'id org_id account_id email name status is_admin invite_expires_at time_zone digest_time created_at',
    },
    connections: { SELECT: 'id org_id kind name status status_reason created_at' },
    metric_sources: { SELECT: 'org_id metric_id cadence_seconds last_success_at paused_reason' },
  },
  // Reads and writes its own organization, except: organizations come from app.create_org, and the audit log
  // is append-only with the time set by the database.
  pulse_org: {
    ...each(
      'persons groups person_groups metrics labels metric_labels grants connections metric_sources datapoints rollups_daily rules alerts subscriptions outbox slack_workspaces slack_identities slack_events ask_log',
      all,
    ),
    orgs: { SELECT: '*', UPDATE: 'name' },
    app_settings: { SELECT: '*', UPDATE: '*' },
    audit_log: { SELECT: '*', INSERT: 'org_id actor_person_id action target detail' },
  },
  // R2 and R11: the account tables, and elsewhere only what routes work.
  pulse_platform: {
    ...each('accounts account_tokens sessions', all),
    // Counted and pruned, never edited (R44).
    auth_attempts: { SELECT: '*', INSERT: '*', DELETE: true },
    orgs: { SELECT: 'id' },
    persons: { SELECT: 'id org_id account_id email status invite_token_hash invite_expires_at time_zone digest_time' },
    metrics: { SELECT: 'id org_id' },
    connections: { SELECT: 'id org_id status' },
    metric_sources: { SELECT: 'id org_id metric_id connection_id next_run_at lease_until' },
    outbox: { SELECT: 'id org_id kind status not_before claimed_at attempts' },
    slack_workspaces: { SELECT: 'id org_id team_id removed_at' },
  },
};

const asPerson = (person: string, sql: string) => t.db.asPerson(person, (tx) => tx.query<{ id: string }>(sql));
const ids = async (rows: Promise<{ id: string }[]>) => (await rows).map((r) => r.id).sort();

describe('pinned protections', () => {
  it('gives each role exactly these rights on every table and column', async () => {
    const expected = Object.entries(RIGHTS).flatMap(([role, tables]) =>
      Object.entries(tables).flatMap(([table, { DELETE, ...rights }]) => [
        ...(DELETE ? [`${role} DELETE ${table}`] : []),
        ...Object.entries(rights).flatMap(([right, cols]) =>
          (cols === '*' ? COLUMNS[table]! : cols).split(' ').map((col) => `${role} ${right} ${table}.${col}`),
        ),
      ]),
    );
    const { rows } = await ownerQuery(
      t.ownerUrl,
      `WITH roles(role) AS (VALUES ('pulse_app'), ('pulse_user'), ('pulse_org'), ('pulse_platform')),
       rel AS (
         SELECT c.oid, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
       )
       SELECT format('%s %s %s.%s', role, p, relname, a.attname) AS v
       FROM roles, rel JOIN pg_attribute a ON a.attrelid = rel.oid AND a.attnum > 0 AND NOT a.attisdropped,
         unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
       WHERE has_column_privilege(role, rel.oid, a.attnum, p)
       UNION ALL
       SELECT format('%s %s %s', role, p, relname) FROM roles, rel, unnest(ARRAY['DELETE','TRUNCATE','TRIGGER']) p
       WHERE has_table_privilege(role, rel.oid, p)`,
    );
    expect(rows.map((r) => r.v).sort()).toEqual(expected.sort());
  });

  it('shows labels and group memberships only as far as allowed', async () => {
    expect(await ids(asPerson(p.junior, 'SELECT id FROM labels'))).toEqual([p.teamLabel, p.companyLabel].sort());
    expect(await ids(asPerson(p.priya, 'SELECT id FROM labels'))).toEqual(
      [p.teamLabel, p.companyLabel, p.financeLabel].sort(),
    );
    expect(await asPerson(p.junior, 'SELECT person_id FROM person_groups')).toEqual([]);
    expect(await asPerson(p.priya, 'SELECT person_id FROM person_groups')).toHaveLength(3);
  });

  it('refuses deleting a label a metric still carries (R10)', async () => {
    const remove = () => asOrg('DELETE FROM labels WHERE id = $1', [p.financeLabel]);
    await expect(remove()).rejects.toMatchObject({ code: '23503' });
    await asOrg('DELETE FROM metric_labels WHERE label_id = $1', [p.financeLabel]);
    await remove();
  });

  it('refuses moving a grant to a group or everyone on a restricted label', async () => {
    const id = randomUUID();
    await add('grants', { id, who_kind: 'person', person_id: p.junior, label_id: p.financeLabel, level: 1, granted_by: p.priya });
    for (const [sql, params] of [
      [`UPDATE grants SET who_kind = 'group', person_id = NULL, group_id = $2 WHERE id = $1`, [id, p.product]],
      [`UPDATE grants SET who_kind = 'everyone', person_id = NULL WHERE id = $1`, [id]],
      ['UPDATE grants SET label_id = $2 WHERE id = $1', [p.engineeringGrant, p.financeLabel]],
    ] as const) {
      await expect(asOrg(sql, [...params]), sql).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('refuses an audit entry that brings its own time', async () => {
    const row = { actor_person_id: p.priya, action: 'a', target: 't' };
    await expect(add('audit_log', { ...row, at: '2020-01-01T00:00:00Z' })).rejects.toMatchObject({ code: '42501' });
    await add('audit_log', row);
  });

  it('lets a session act only as a person of its own account', async () => {
    const account = (await asOrg('SELECT account_id FROM persons WHERE id = $1', [p.junior])) as { account_id: string }[];
    const session = (person: string) =>
      t.db.asPlatform((tx) =>
        insert(tx, 'sessions', {
          token_hash: randomUUID(),
          account_id: account[0]!.account_id,
          person_id: person,
          expires_at: '2027-01-01T00:00:00Z',
        }),
      );
    await expect(session(p.rev)).rejects.toMatchObject({ code: '23503' });
    await session(p.junior);
  });

  it.each([NaN, Infinity, -Infinity])('refuses a datapoint, rollup or threshold of %s', async (value) => {
    const row = { metric_id: p.latency, ts: '2026-11-01T00:00:00Z', value };
    await expect(add('datapoints', row)).rejects.toMatchObject({ code: '23514' });
    const rollup = { metric_id: p.latency, day: '2026-11-01', avg: 1, sum: 1, last: 1, min: 1, max: 1, count: 1 };
    for (const col of ['avg', 'sum', 'last', 'min', 'max']) {
      await expect(add('rollups_daily', { ...rollup, [col]: value }), col).rejects.toMatchObject({ code: '23514' });
    }
    const rule = { metric_id: p.latency, kind: 'threshold', op: '>', threshold: value };
    await expect(add('rules', rule)).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses the same grant twice, but not another level', async () => {
    const grant = (level: number) =>
      add('grants', { who_kind: 'everyone', metric_id: p.latency, level, granted_by: p.priya });
    await grant(1);
    await expect(grant(1)).rejects.toMatchObject({ code: '23505' });
    await grant(2);
  });
});

const update = (person: string, set: string) => asOrg(`UPDATE persons SET ${set} WHERE id = $1`, [person]);
const activeAdmins = async () =>
  (await ids(asOrg(`SELECT id FROM persons WHERE is_admin AND status = 'active'`) as Promise<{ id: string }[]>));

describe('removing a person (R15)', () => {
  /** Rows that belong to someone else, or to nobody in particular. */
  const others = (person: string) =>
    Promise.all(
      ['grants', 'person_groups', 'subscriptions', 'rules'].map((table) =>
        asOrg(
          `SELECT to_jsonb(x)::text AS row FROM ${table} x WHERE person_id IS DISTINCT FROM $1 ORDER BY 1`,
          [person],
        ),
      ),
    );
  const own = async (person: string) => {
    const counts: Record<string, number> = {};
    for (const table of ['grants', 'person_groups', 'subscriptions', 'rules']) {
      counts[table] = (await asOrg(`SELECT 1 FROM ${table} WHERE person_id = $1`, [person])).length;
    }
    return counts;
  };
  const nothing = { grants: 0, person_groups: 0, subscriptions: 0, rules: 0 };
  const levels = (person: string) =>
    t.db.asOrg(p.org, async (tx) => {
      const out: number[] = [];
      for (const metric of [p.latency, p.signups, p.mrr]) {
        out.push((await tx.query<{ v: number }>('SELECT app.effective_level($1, $2) AS v', [person, metric]))[0]!.v);
      }
      return out;
    });

  it('deletes what was theirs, and a re-invitation starts from nothing', async () => {
    const rule = randomUUID();
    await add('person_groups', { person_id: p.rev, group_id: p.engineering });
    await add('rules', { id: rule, metric_id: p.mrr, person_id: p.rev, kind: 'threshold', op: '>', threshold: 1 });
    await add('alerts', { rule_id: rule, state: 'firing', value: 2 });
    await update(p.rev, `is_admin = true, invite_token_hash = 'token-${p.tag}', invite_expires_at = now()`);
    // Given by them to someone else: it stays.
    await add('grants', { who_kind: 'person', person_id: p.junior, metric_id: p.latency, level: 2, granted_by: p.rev });
    expect(Object.values(await own(p.rev)).every((n) => n > 0)).toBe(true);
    expect(await levels(p.rev)).toEqual([1, 1, 3]);
    const before = await others(p.rev);

    await update(p.rev, `status = 'removed'`);
    expect(await own(p.rev)).toEqual(nothing);
    expect(await asOrg('SELECT 1 FROM alerts WHERE rule_id = $1', [rule])).toEqual([]);
    expect(await asOrg('SELECT is_admin, invite_token_hash FROM persons WHERE id = $1', [p.rev])).toEqual([
      { is_admin: false, invite_token_hash: null },
    ]);
    expect(await others(p.rev)).toEqual(before);

    await update(p.rev, `status = 'invited', invite_token_hash = 'again-${p.tag}'`);
    await update(p.rev, `status = 'active'`);
    expect(await own(p.rev)).toEqual(nothing);
    expect(await levels(p.rev)).toEqual([0, 1, 0]);
    expect(await activeAdmins()).toEqual([p.priya]);
    expect(await others(p.rev)).toEqual(before);
  });

  it('skips their unsent messages, and nobody else\'s', async () => {
    const other = await asOrg('SELECT status FROM outbox WHERE person_id = $1', [p.junior]);
    for (const status of ['sending', 'sent']) {
      await add('outbox', { kind: 'alert', person_id: p.rev, payload: {}, dedupe_key: status, status });
    }
    await update(p.rev, `status = 'removed'`);
    expect(await asOrg('SELECT status FROM outbox WHERE person_id = $1 ORDER BY status', [p.rev])).toEqual([
      { status: 'sent' }, // stays as history
      { status: 'skipped' },
      { status: 'skipped' },
    ]);
    expect(await asOrg('SELECT status FROM outbox WHERE person_id = $1', [p.junior])).toEqual(other);
  });

  it('does not bring back what was given to them while removed', async () => {
    await update(p.rev, `status = 'removed'`);
    await add('grants', { who_kind: 'person', person_id: p.rev, metric_id: p.mrr, level: 3, granted_by: p.priya });
    await refused(update(p.rev, 'is_admin = true'));
    await update(p.rev, `status = 'active'`);
    expect(await levels(p.rev)).toEqual([0, 1, 0]);
  });

  it('also clears an invitation that was never accepted', async () => {
    const id = randomUUID();
    await add('persons', { id, email: `gone-${p.tag}@a.test`, status: 'invited', is_admin: true, invite_token_hash: `gone-${p.tag}` });
    await add('person_groups', { person_id: id, group_id: p.engineering });
    await add('grants', { who_kind: 'person', person_id: id, metric_id: p.mrr, level: 1, granted_by: p.priya });
    await update(id, `status = 'removed'`);
    expect(await own(id)).toEqual(nothing);
    expect(await asOrg('SELECT is_admin, invite_token_hash FROM persons WHERE id = $1', [id])).toEqual([
      { is_admin: false, invite_token_hash: null },
    ]);
  });
});

describe('the last active admin (R16)', () => {
  /** An active admin nothing refers to, so no foreign key stands in the way of deleting them. */
  const addAdmin = async () => {
    const id = randomUUID();
    const email = `admin-${id}@a.test`;
    const account_id = await createAccount(t.db, email);
    await add('persons', { id, account_id, email, status: 'active', is_admin: true });
    return id;
  };
  const remove = (person: string) => asOrg('DELETE FROM persons WHERE id = $1', [person]);

  it.each(['is_admin = false', `status = 'removed'`, `status = 'invited'`])('cannot be changed by %s', async (set) => {
    // An invited admin does not count.
    await add('persons', { email: `inv-${p.tag}@a.test`, status: 'invited', is_admin: true });
    await refused(update(p.priya, set));
    expect(await activeAdmins()).toEqual([p.priya]);
  });

  it('cannot be deleted', async () => {
    const second = await addAdmin();
    await update(p.priya, 'is_admin = false');
    const error = await refused(remove(second));
    expect(error.code, error.message).not.toBe('23503');
    expect(await activeAdmins()).toEqual([second]);
  });

  it('leaves other admins free to be demoted, removed or deleted, and the last one free to be edited', async () => {
    const [a, b, c] = [await addAdmin(), await addAdmin(), await addAdmin()];
    await update(a, 'is_admin = false');
    await update(b, `status = 'removed'`);
    await remove(c);
    await update(p.priya, `name = 'Priya', time_zone = 'Asia/Kolkata'`);
    expect(await activeAdmins()).toEqual([p.priya]);
  });

  it('can hand the role over in one statement', async () => {
    await asOrg('UPDATE persons SET is_admin = (id = $1) WHERE id IN ($1, $2)', [p.eng, p.priya]);
    expect(await activeAdmins()).toEqual([p.eng]);
  });

  it('does not deadlock when two transactions change the same two people in opposite order', async () => {
    const [a, b] = [await addAdmin(), await addAdmin()];
    const both = (first: string, second: string) =>
      t.db.asOrg(p.org, async (tx) => {
        await tx.query('UPDATE persons SET is_admin = false WHERE id = $1', [first]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await tx.query('UPDATE persons SET is_admin = false WHERE id = $1', [second]);
      });
    await Promise.all([both(a, b), both(b, a)]);
    expect(await activeAdmins()).toEqual([p.priya]);
  });

  it.each(['is_admin = false', `status = 'removed'`])(
    'survives two admins making each other %s at the same time',
    async (set) => {
      const second = await addAdmin();
      let late: Promise<string> = Promise.resolve('not started');
      await t.db.asOrg(p.org, async (tx) => {
        await tx.query(`UPDATE persons SET ${set} WHERE id = $1`, [second]);
        late = update(p.priya, set).then(
          () => 'accepted',
          () => 'refused',
        );
        // Long enough for the other to run while this one is still uncommitted.
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(await late).toBe('refused');
      expect(await activeAdmins()).toEqual([p.priya]);
    },
  );
});

describe('time zones (R17)', () => {
  const metric = (time_zone: string) => ({
    slug: `tz-${randomUUID()}`,
    name: 'tz',
    unit: 'count',
    grain: 'day',
    rollup: 'sum',
    time_zone,
  });

  // Postgres itself takes Mars5 as a POSIX zone five hours west of UTC.
  it.each(['Mars/Base', 'Mars5', ''])('refuses %j for a person and a metric', async (zone) => {
    await refused(asOrg('UPDATE persons SET time_zone = $2 WHERE id = $1', [p.junior, zone]));
    await refused(asOrg('UPDATE metrics SET time_zone = $2 WHERE id = $1', [p.latency, zone]));
    await refused(add('persons', { email: `tz-${p.tag}@a.test`, time_zone: zone }));
    await refused(add('metrics', metric(zone)));
  });

  it.each(['UTC', 'Asia/Kolkata', 'America/New_York'])('accepts %s', async (zone) => {
    await asOrg('UPDATE persons SET time_zone = $2 WHERE id = $1', [p.junior, zone]);
    await add('metrics', metric(zone));
  });
});

describe('sign-in attempts (R44)', () => {
  const insertOne = 'INSERT INTO auth_attempts (kind, key_hash) VALUES ($1, $2)';

  it('are written, counted and pruned by the platform', async () => {
    const key = `hash-${p.tag}`;
    const rows = await t.db.asPlatform(async (tx) => {
      await tx.query(insertOne, ['login', key]);
      await tx.query(insertOne, ['login', key]);
      return tx.query(
        `SELECT count(*)::int AS n, bool_and(created_at > now() - interval '1 minute') AS fresh
         FROM auth_attempts WHERE kind = $1 AND key_hash = $2`,
        ['login', key],
      );
    });
    expect(rows).toEqual([{ n: 2, fresh: true }]);
    await t.db.asPlatform((tx) => tx.query('DELETE FROM auth_attempts WHERE key_hash = $1', [key]));
    expect(await t.db.asPlatform((tx) => tx.query('SELECT 1 FROM auth_attempts WHERE key_hash = $1', [key]))).toEqual([]);
  });

  it('cannot be changed, and no other role can touch them', async () => {
    const statements = ['SELECT * FROM auth_attempts', 'DELETE FROM auth_attempts', "UPDATE auth_attempts SET kind = 'x'"];
    for (const sql of [...statements, "INSERT INTO auth_attempts (kind, key_hash) VALUES ('login', 'h')"]) {
      for (const run of [() => asOrg(sql), () => asPerson(p.priya, sql)]) {
        expect((await refused(run())).code, sql).toBe('42501');
      }
    }
    const update = t.db.asPlatform((tx) => tx.query(statements[2]!));
    expect((await refused(update)).code).toBe('42501');
  });

  it('has an index for the lookup', async () => {
    const { rows } = await ownerQuery(t.ownerUrl, `SELECT indexdef FROM pg_indexes WHERE tablename = 'auth_attempts'`);
    expect(rows.map((r) => r.indexdef).join('\n')).toMatch(/\((kind, key_hash|key_hash, kind)\b/);
  });
});

describe('a removed Slack workspace (R47)', () => {
  const install = (org: string, installer: string) =>
    t.db.asOrg(org, (tx) =>
      insert(tx, 'slack_workspaces', { org_id: org, team_id: p.team, bot_token_encrypted: Buffer.from('x'), installed_by: installer }),
    );
  const uninstall = () =>
    t.db.asOrg(p.org, async (tx) => {
      await tx.query('UPDATE slack_workspaces SET removed_at = now(), bot_token_encrypted = NULL WHERE team_id = $1', [p.team]);
      await tx.query('DELETE FROM slack_identities WHERE team_id = $1', [p.team]);
    });
  const rows = (org: string) =>
    t.db.asOrg(org, (tx) =>
      tx.query('SELECT org_id, removed_at IS NULL AS live FROM slack_workspaces WHERE team_id = $1', [p.team]),
    );
  const identity = (org: string) =>
    t.db.asOrg(org, (tx) => insert(tx, 'slack_identities', { org_id: org, team_id: p.team, slack_user_id: `U${p.tag}` }));
  const identities = (org: string) =>
    t.db.asOrg(org, (tx) => tx.query('SELECT org_id FROM slack_identities WHERE team_id = $1', [p.team]));

  it('cannot be installed elsewhere while still installed', async () => {
    expect((await refused(install(p.otherOrg, p.outsider))).code).toBe('23505');
  });

  it('can be installed for a second organization, which neither sees nor affects the first', async () => {
    await uninstall();
    expect(await identities(p.org)).toEqual([]);
    await install(p.otherOrg, p.outsider);
    await identity(p.otherOrg); // the same Slack user id as the first organization had

    expect(await rows(p.org)).toEqual([{ org_id: p.org, live: false }]);
    expect(await rows(p.otherOrg)).toEqual([{ org_id: p.otherOrg, live: true }]);
    expect(await identities(p.org)).toEqual([]);
    for (const [me, them] of [[p.org, p.otherOrg], [p.otherOrg, p.org]]) {
      for (const sql of [
        'UPDATE slack_workspaces SET removed_at = now() WHERE org_id = $1 RETURNING id',
        'DELETE FROM slack_workspaces WHERE org_id = $1 RETURNING id',
        'DELETE FROM slack_identities WHERE org_id = $1 RETURNING id',
      ]) {
        expect(await t.db.asOrg(me!, (tx) => tx.query(sql, [them])), sql).toEqual([]);
      }
    }
    expect(await identities(p.otherOrg)).toEqual([{ org_id: p.otherOrg }]);

    // The first cannot take it back while the second has it.
    const revive = asOrg('UPDATE slack_workspaces SET removed_at = NULL, bot_token_encrypted = $2 WHERE team_id = $1', [
      p.team,
      Buffer.from('x'),
    ]);
    expect((await refused(revive)).code).toBe('23505');
  });
});
