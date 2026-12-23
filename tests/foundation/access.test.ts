import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Tx } from '../../src/lib/db.ts';
import { orgTables } from '../helpers/catalog.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { createAccount, createOrg, insert, seedPersonas, type Personas } from '../helpers/seed.ts';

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

const asPerson = <T = Record<string, unknown>>(person: string, sql: string, params?: unknown[]) =>
  t.db.asPerson(person, (tx) => tx.query<T>(sql, params));
const asOrg = <T = Record<string, unknown>>(org: string, sql: string, params?: unknown[]) =>
  t.db.asOrg(org, (tx) => tx.query<T>(sql, params));
const asPlatform = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
  t.db.asPlatform((tx) => tx.query<T>(sql, params));

const column = async (rows: Promise<Record<string, unknown>[]>) => (await rows).map((r) => Object.values(r)[0]).sort();
const sorted = (...v: unknown[]) => v.sort();

const levelIn = async (tx: Tx, person: string, metric: string) =>
  (await tx.query<{ level: number }>('SELECT app.effective_level($1, $2) AS level', [person, metric]))[0]!.level;
/** As background work asks: in the organization of the metric. */
const level = (person: string, metric: string, org = p.org) => t.db.asOrg(org, (tx) => levelIn(tx, person, metric));
/** [latency, signups, mrr] */
const levels = (person: string) => Promise.all([p.latency, p.signups, p.mrr].map((m) => level(person, m)));

const grant = (row: Record<string, unknown>) =>
  t.db.asOrg(p.org, (tx) => insert(tx, 'grants', { org_id: p.org, granted_by: p.priya, ...row }));
const addLabel = (metric: string, label: string) =>
  t.db.asOrg(p.org, (tx) => insert(tx, 'metric_labels', { org_id: p.org, metric_id: metric, label_id: label }));
const setStatus = (person: string, status: string) =>
  asOrg(p.org, 'UPDATE persons SET status = $2 WHERE id = $1', [person, status]);
const owners = (metric: string, org = p.org) => column(asOrg(org, 'SELECT app.metric_owners($1)', [metric]));
const isAdmin = async (person: string, org = p.org) =>
  (await asOrg<{ v: boolean }>(org, 'SELECT app.is_admin($1) AS v', [person]))[0]!.v;
const adminRows = async (person: string, fn: 'admin_metrics' | 'admin_ask_log') =>
  JSON.stringify(await asPerson(person, `SELECT to_jsonb(x) AS row FROM app.${fn}() x`));

/** 42501 counts as "nothing": the role may not read the table at all. */
const rowsOrDenied = async (query: Promise<unknown[]>) => {
  try {
    return await query;
  } catch (error) {
    if ((error as { code?: string }).code !== '42501') throw error;
    return [];
  }
};

describe('levels', () => {
  it('gives junior, priya and outsider exactly what was granted', async () => {
    const asSelf = (person: string) =>
      t.db.asPerson(person, async (tx) => [
        await levelIn(tx, person, p.latency),
        await levelIn(tx, person, p.signups),
        await levelIn(tx, person, p.mrr),
      ]);
    expect(await asSelf(p.junior)).toEqual([1, 1, 0]);
    expect(await asSelf(p.priya)).toEqual([0, 1, 0]);
    expect(await asSelf(p.outsider)).toEqual([0, 0, 0]);
    expect(await asSelf(p.rev)).toEqual([0, 1, 3]);
    expect(await asSelf(p.pm)).toEqual([0, 1, 0]);
    expect(await levels(p.junior)).toEqual([1, 1, 0]);
    expect(await levels(p.outsider)).toEqual([0, 0, 0]);
    expect(await level(p.outsider, p.otherMetric, p.otherOrg)).toBe(1);
  });

  it('takes the highest of overlapping grants and returns each with its via', async () => {
    const own = randomUUID();
    await grant({ id: own, who_kind: 'person', person_id: p.junior, metric_id: p.latency, level: 3 });
    expect(await level(p.junior, p.latency)).toBe(3);
    const rows = await asPerson<{ level: number; via: string; grant_id: string }>(
      p.junior,
      'SELECT level, via, grant_id FROM app.access($1) WHERE metric_id = $2 ORDER BY level',
      [p.junior, p.latency],
    );
    expect(rows.map((r) => [r.level, r.grant_id])).toEqual([
      [1, p.engineeringGrant],
      [3, own],
    ]);
    expect(rows.every((r) => r.via)).toBe(true);
    expect(new Set(rows.map((r) => r.via)).size).toBe(2);
  });

  it('gives an invited person nothing until they accept', async () => {
    const id = randomUUID();
    const email = `new-${p.tag}@a.test`;
    await t.db.asOrg(p.org, async (tx) => {
      await insert(tx, 'persons', {
        id,
        org_id: p.org,
        email,
        status: 'invited',
        invite_token_hash: `hash-${p.tag}`,
        invite_expires_at: '2027-01-01T00:00:00Z',
      });
      await insert(tx, 'person_groups', { org_id: p.org, person_id: id, group_id: p.engineering });
    });
    await grant({ who_kind: 'person', person_id: id, metric_id: p.mrr, level: 1 });
    expect(await levels(id)).toEqual([0, 0, 0]);
    expect(await asPerson(id, 'SELECT id FROM metrics')).toEqual([]);

    const account = await createAccount(t.db, email);
    await asOrg(p.org, `UPDATE persons SET status = 'active', account_id = $2 WHERE id = $1`, [id, account]);
    expect(await levels(id)).toEqual([1, 1, 1]);
  });

  it('gives a removed person nothing', async () => {
    expect(await levels(p.rev)).toEqual([0, 1, 3]);
    await setStatus(p.rev, 'removed');
    expect(await levels(p.rev)).toEqual([0, 0, 0]);
    expect(await asPerson(p.rev, 'SELECT id FROM metrics')).toEqual([]);
    expect(await asPerson(p.rev, 'SELECT metric_id FROM datapoints')).toEqual([]);
    expect(await owners(p.mrr)).toEqual([]);
  });

  it('keeps a restricted metric to named people whatever else grants it', async () => {
    await addLabel(p.mrr, p.companyLabel);
    await grant({ who_kind: 'everyone', label_id: p.companyLabel, level: 2 });
    expect(await level(p.junior, p.mrr)).toBe(0);
    await grant({ who_kind: 'group', group_id: p.engineering, metric_id: p.mrr, level: 3 });
    expect(await level(p.junior, p.mrr)).toBe(0);
    await grant({ who_kind: 'everyone', metric_id: p.mrr, level: 2 });
    expect(await level(p.junior, p.mrr)).toBe(0);
    expect(await asPerson(p.junior, 'SELECT id FROM metrics WHERE id = $1', [p.mrr])).toEqual([]);
    expect(await owners(p.mrr)).toEqual([p.rev]);
    expect(await level(p.rev, p.mrr)).toBe(3);
    // A named grant on the restricted label itself does reach it.
    await grant({ who_kind: 'person', person_id: p.junior, label_id: p.financeLabel, level: 1 });
    expect(await level(p.junior, p.mrr)).toBe(1);
  });

  it('takes a group grant away when a restricted label is added', async () => {
    await grant({ who_kind: 'group', group_id: p.engineering, metric_id: p.latency, level: 3 });
    expect(await level(p.junior, p.latency)).toBe(3);
    await addLabel(p.latency, p.financeLabel);
    expect(await level(p.junior, p.latency)).toBe(0);
    expect(await owners(p.latency)).toEqual([]);
  });

  it('removes access in the next transaction when the grant is deleted', async () => {
    expect(await level(p.junior, p.latency)).toBe(1);
    await asOrg(p.org, 'DELETE FROM grants WHERE id = $1', [p.engineeringGrant]);
    expect(await level(p.junior, p.latency)).toBe(0);
    expect(await asPerson(p.junior, 'SELECT id FROM metrics WHERE id = $1', [p.latency])).toEqual([]);
  });

  it('lists active people with an Own grant as owners, not admins', async () => {
    expect(await owners(p.mrr)).toEqual([p.rev]);
    expect(await owners(p.signups)).toEqual([]);
    await grant({ who_kind: 'group', group_id: p.product, metric_id: p.signups, level: 3 });
    expect(await owners(p.signups)).toEqual([p.pm]);
    await setStatus(p.pm, 'removed');
    expect(await owners(p.signups)).toEqual([]);
  });

  it('answers nothing about another organization (R4)', async () => {
    const about = async (tx: Tx) => ({
      access: await tx.query('SELECT * FROM app.access($1)', [p.rev]),
      level: await levelIn(tx, p.rev, p.mrr),
      owners: await tx.query('SELECT app.metric_owners($1)', [p.mrr]),
      admin: (await tx.query<{ v: boolean }>('SELECT app.is_admin($1) AS v', [p.priya]))[0]!.v,
    });
    const nothing = { access: [], level: 0, owners: [], admin: false };
    expect(await t.db.asOrg(p.otherOrg, about)).toEqual(nothing);
    expect(await t.db.asPerson(p.outsider, about)).toEqual(nothing);
    const own = await t.db.asOrg(p.org, about);
    expect(own).toMatchObject({ level: 3, admin: true });
    expect(own.access.length).toBeGreaterThan(0);
    expect(own.owners).toHaveLength(1);
  });
});

describe('organizations are apart', () => {
  it('shows the other organization no row of any org_id table', async () => {
    for (const table of await orgTables(t.ownerUrl)) {
      const sql = `SELECT ${table.key} FROM ${table.name} WHERE ${table.key} = $1`;
      const anyForeign = `SELECT ${table.key} FROM ${table.name} WHERE ${table.key} <> $1`;
      // Seeded, so an empty answer below means refused, not empty.
      expect((await asOrg(p.org, sql, [p.org])).length, `${table.name} is not seeded`).toBeGreaterThan(0);
      expect(await asOrg(p.otherOrg, anyForeign, [p.otherOrg]), table.name).toEqual([]);
      expect(await rowsOrDenied(asPerson(p.outsider, sql, [p.org])), table.name).toEqual([]);
    }
  });

  it('refuses inserting a row of the other organization into any org_id table', async () => {
    for (const table of await orgTables(t.ownerUrl)) {
      const { rows } = await ownerQuery(
        t.ownerUrl,
        `SELECT to_jsonb(x)::text AS row FROM ${table.name} x WHERE ${table.key} = '${p.org}' LIMIT 1`,
      );
      expect(rows, `${table.name} is not seeded`).toHaveLength(1);
      const sql = `INSERT INTO ${table.name} SELECT * FROM jsonb_populate_record(NULL::${table.name}, $1::jsonb)`;
      await expect(asOrg(p.otherOrg, sql, [rows[0].row]), table.name).rejects.toMatchObject({ code: '42501' });
      await expect(asPerson(p.outsider, sql, [rows[0].row]), table.name).rejects.toMatchObject({ code: '42501' });
    }
  });

  type Refs = Record<'person' | 'metric' | 'group' | 'label' | 'connection' | 'rule' | 'team', string>;
  type Case = [table: string, pointers: (keyof Refs)[], row: (r: Refs) => Record<string, unknown>];
  const cases: Case[] = [
    ['person_groups', ['person', 'group'], (r) => ({ person_id: r.person, group_id: r.group })],
    ['metric_labels', ['metric', 'label'], (r) => ({ metric_id: r.metric, label_id: r.label })],
    ['grants', ['person', 'metric'], (r) => ({ who_kind: 'person', person_id: r.person, metric_id: r.metric, level: 1, granted_by: r.person })],
    ['grants', ['group', 'label'], (r) => ({ who_kind: 'group', group_id: r.group, label_id: r.label, level: 1, granted_by: p.outsider })],
    ['grants', ['person'], (r) => ({ who_kind: 'everyone', label_id: p.otherLabel, level: 1, granted_by: r.person })],
    ['metric_sources', ['metric', 'connection'], (r) => ({ metric_id: r.metric, connection_id: r.connection, config: {}, cadence_seconds: 60, next_run_at: new Date() })],
    ['datapoints', ['metric'], (r) => ({ metric_id: r.metric, ts: '2026-11-01T00:00:00Z', value: 1 })],
    ['rollups_daily', ['metric'], (r) => ({ metric_id: r.metric, day: '2026-11-01', avg: 1, sum: 1, last: 1, min: 1, max: 1, count: 1 })],
    ['rules', ['metric', 'person'], (r) => ({ metric_id: r.metric, person_id: r.person, kind: 'threshold', op: '>', threshold: 1 })],
    ['alerts', ['rule'], (r) => ({ rule_id: r.rule, state: 'firing', fired_at: new Date(), value: 1 })],
    ['subscriptions', ['person', 'metric'], (r) => ({ person_id: r.person, metric_id: r.metric })],
    ['outbox', ['person'], (r) => ({ kind: 'alert', person_id: r.person, payload: {}, dedupe_key: randomUUID(), not_before: new Date(), status: 'pending' })],
    ['ask_log', ['person'], (r) => ({ person_id: r.person, surface: 'web', question: 'q' })],
    ['slack_workspaces', ['person'], (r) => ({ team_id: randomUUID(), bot_token_encrypted: Buffer.from('x'), installed_by: r.person })],
    ['slack_identities', ['person', 'team'], (r) => ({ team_id: r.team, slack_user_id: 'U1', person_id: r.person })],
    ['audit_log', ['person'], (r) => ({ actor_person_id: r.person, action: 'a', target: 't', detail: {} })],
  ];

  it.each(cases)('refuses a %s row pointing at another organization (%j)', async (table, pointers, row) => {
    const mine: Refs = {
      person: p.outsider,
      metric: p.otherMetric,
      group: p.otherGroup,
      label: p.otherLabel,
      connection: p.otherConnection,
      rule: p.otherRule,
      team: p.otherTeam,
    };
    const theirs: Refs = {
      person: p.junior,
      metric: p.mrr,
      group: p.engineering,
      label: p.companyLabel,
      connection: p.connection,
      rule: p.latencyRule,
      team: p.team,
    };
    const attempt = (refs: Refs) =>
      t.db.asOrg(p.otherOrg, async (tx) => {
        await insert(tx, table, { org_id: p.otherOrg, ...row(refs) });
        throw new Error('rolled back');
      });
    // The same row with only its own organization's ids is accepted.
    await expect(attempt(mine)).rejects.toThrow('rolled back');
    for (const key of pointers) {
      await expect(attempt({ ...mine, [key]: theirs[key] }), key).rejects.toMatchObject({
        code: expect.stringMatching(/^(23503|42501)$/),
      });
    }
  });
});

describe('what a person can read and write', () => {
  const metricTables = ['datapoints', 'rollups_daily', 'rules', 'metric_labels'];

  it('hides every row of a metric without access', async () => {
    const seen = async (person: string, table: string, col = 'metric_id') =>
      [...new Set(await column(asPerson(person, `SELECT ${col} FROM ${table}`)))];
    expect(await seen(p.junior, 'metrics', 'id')).toEqual(sorted(p.latency, p.signups));
    for (const table of metricTables) {
      expect(await seen(p.junior, table), table).toEqual(sorted(p.latency, p.signups));
      expect(await seen(p.rev, table), table).toEqual(sorted(p.mrr, p.signups));
    }
    expect(await seen(p.junior, 'alerts', 'rule_id')).toEqual([p.latencyRule]);
    expect(await seen(p.rev, 'alerts', 'rule_id')).toEqual([p.mrrRule]);
    expect(await seen(p.rev, 'metrics', 'id')).toEqual(sorted(p.mrr, p.signups));
    expect(await asPerson(p.junior, 'SELECT count(*)::int AS n FROM datapoints')).toEqual([{ n: 6 }]);
  });

  it('refuses credentials, and gives connections to admins only', async () => {
    for (const person of [p.junior, p.priya]) {
      await expect(asPerson(person, 'SELECT credentials_encrypted FROM connections')).rejects.toMatchObject({
        code: '42501',
      });
    }
    const sql = 'SELECT id, name, status FROM connections';
    expect(await asPerson(p.junior, sql)).toEqual([]);
    expect(await asPerson(p.priya, sql)).toEqual([{ id: p.connection, name: 'Stripe live', status: 'connected' }]);
    expect(await rowsOrDenied(asPerson(p.junior, 'SELECT bot_token_encrypted FROM slack_workspaces'))).toEqual([]);
  });

  it('refuses every insert, update and delete with 42501', async () => {
    const tables = [
      ...(await orgTables(t.ownerUrl)),
      { name: 'accounts', key: 'id' },
      { name: 'account_tokens', key: 'account_id' },
      { name: 'sessions', key: 'account_id' },
    ];
    for (const { name, key } of tables) {
      for (const sql of [
        `INSERT INTO ${name} DEFAULT VALUES`,
        `UPDATE ${name} SET ${key} = ${key}`,
        `DELETE FROM ${name}`,
      ]) {
        await expect(asPerson(p.junior, sql), sql).rejects.toMatchObject({ code: '42501' });
      }
    }
  });

  it('shows a person only their own subscriptions, outbox, ask log and person row', async () => {
    for (const person of [p.junior, p.rev]) {
      for (const table of ['subscriptions', 'outbox', 'ask_log']) {
        expect(await column(asPerson(person, `SELECT person_id FROM ${table}`)), table).toEqual([person]);
      }
      expect(await column(asPerson(person, 'SELECT id FROM persons'))).toEqual([person]);
    }
  });

  it('shows audit log, grants, groups and people to admins of the organization only', async () => {
    for (const table of ['audit_log', 'grants', 'groups', 'persons']) {
      expect(await asPerson(p.junior, `SELECT org_id FROM ${table}`).then((r) => r.length), table).toBe(
        table === 'persons' ? 1 : 0,
      );
      const orgs = await column(asPerson(p.priya, `SELECT org_id FROM ${table}`));
      expect(new Set(orgs), table).toEqual(new Set([p.org]));
    }
    expect(await asPerson(p.priya, 'SELECT id FROM persons')).toHaveLength(5);
  });

  it('lets an admin read definitions, never values', async () => {
    const all = await adminRows(p.priya, 'admin_metrics');
    for (const slug of ['latency', 'signups', 'mrr']) {
      expect(all).toContain(`${slug} name ${p.tag}`);
      expect(all).toContain(`${slug} description ${p.tag}`);
    }
    for (const text of ['team:engineering', 'company-wide', 'restricted:finance', '4321.5']) expect(all).toContain(text);
    expect(all).not.toContain('987654');
    expect(all).not.toContain(p.otherMetric);
    expect(await adminRows(p.junior, 'admin_metrics')).toBe('[]');
    expect(await adminRows(p.rev, 'admin_metrics')).toBe('[]');
    const outside = await adminRows(p.outsider, 'admin_metrics');
    for (const text of ['restricted:finance', `mrr name ${p.tag}`]) expect(outside).not.toContain(text);

    for (const table of ['metrics', 'datapoints', 'rollups_daily']) {
      const col = table === 'metrics' ? 'id' : 'metric_id';
      const rows = await column(asPerson(p.priya, `SELECT ${col} FROM ${table}`));
      expect([...new Set(rows)], table).toEqual([p.signups]);
    }
    expect(await asPerson(p.priya, 'SELECT id FROM alerts')).toEqual([]);
  });

  it('gives admins the ask log, with replies only for metrics they can see', async () => {
    // junior asked about signups (priya sees it), rev about mrr (she does not).
    await t.db.asOrg(p.org, (tx) =>
      insert(tx, 'ask_log', {
        org_id: p.org,
        person_id: p.rev,
        surface: 'web',
        question: `both question ${p.tag}`,
        metric_ids: [p.signups, p.mrr],
        reply: `both reply ${p.tag}`,
      }),
    );
    const before = await adminRows(p.priya, 'admin_ask_log');
    for (const q of ['junior', 'rev', 'both']) expect(before).toContain(`${q} question ${p.tag}`);
    expect(before).toContain(`junior reply ${p.tag}`);
    expect(before).not.toContain(`rev reply ${p.tag}`);
    expect(before).not.toContain(`both reply ${p.tag}`);
    expect(await adminRows(p.junior, 'admin_ask_log')).toBe('[]');
    expect(await adminRows(p.rev, 'admin_ask_log')).toBe('[]');
    expect(await adminRows(p.outsider, 'admin_ask_log')).not.toContain(p.tag);

    await grant({ who_kind: 'person', person_id: p.priya, metric_id: p.mrr, level: 1 });
    const after = await adminRows(p.priya, 'admin_ask_log');
    expect(after).toContain(`rev reply ${p.tag}`);
    expect(after).toContain(`both reply ${p.tag}`);
  });

  it('decides on the reply by metric_ids alone, hiding it when incomplete or unknown (R9)', async () => {
    const cases: [name: string, metricIds: (string | null)[] | null, shown: boolean][] = [
      ['null', null, false],
      ['empty', [], true],
      ['unknown', [p.signups, randomUUID()], false],
      ['foreign', [p.otherMetric], false],
      ['null-element', [p.signups, null], false],
      ['visible', [p.signups], true],
    ];
    for (const [name, metricIds] of cases) {
      await t.db.asOrg(p.org, (tx) =>
        insert(tx, 'ask_log', {
          org_id: p.org,
          person_id: p.rev,
          surface: 'web',
          question: `${name} question`,
          // Says "visible" in every case, and must not be believed.
          interpretation: { metricIds: [p.signups] },
          tool_calls: JSON.stringify([{ name: 'getSeries', args: { metricId: p.signups } }]),
          metric_ids: metricIds,
          reply: `${name} reply`,
        }),
      );
    }
    const rows = await asPerson<{ question: string; reply: string | null; reply_hidden: boolean }>(
      p.priya,
      'SELECT question, reply, reply_hidden FROM app.admin_ask_log()',
    );
    for (const [name, , shown] of cases) {
      expect(rows.find((r) => r.question === `${name} question`), name).toEqual({
        question: `${name} question`,
        reply: shown ? `${name} reply` : null,
        reply_hidden: !shown,
      });
    }
  });

  it('hides personal rules, and their alerts, from everyone else', async () => {
    const id = randomUUID();
    await t.db.asOrg(p.org, async (tx) => {
      await insert(tx, 'rules', { id, org_id: p.org, metric_id: p.signups, person_id: p.junior, kind: 'threshold', op: '>', threshold: 77.5 });
      await insert(tx, 'alerts', { org_id: p.org, rule_id: id, state: 'firing', value: 78 });
    });
    for (const [person, n] of [[p.junior, 1], [p.pm, 0], [p.priya, 0]] as const) {
      expect(await asPerson(person, 'SELECT id FROM rules WHERE id = $1', [id])).toHaveLength(n);
      expect(await asPerson(person, 'SELECT id FROM alerts WHERE rule_id = $1', [id])).toHaveLength(n);
    }
    expect(await adminRows(p.priya, 'admin_metrics')).not.toContain('77.5');
  });

  it('tells a person about the access of others only if they are an admin', async () => {
    const about = (asker: string) =>
      t.db.asPerson(asker, async (tx) => ({
        access: (await tx.query('SELECT * FROM app.access($1)', [p.rev])).length > 0,
        level: await levelIn(tx, p.rev, p.mrr),
        owners: (await tx.query('SELECT app.metric_owners($1)', [p.mrr])).length,
      }));
    expect(await about(p.junior)).toEqual({ access: false, level: 0, owners: 0 });
    expect(await about(p.priya)).toEqual({ access: true, level: 3, owners: 1 });
  });

  it('ignores pulse.org_id in a person transaction', async () => {
    const invited = randomUUID();
    await t.db.asOrg(p.org, (tx) =>
      insert(tx, 'persons', { id: invited, org_id: p.org, email: `inv-${p.tag}@a.test`, status: 'invited', is_admin: true }),
    );
    for (const [person, org] of [[p.outsider, p.otherOrg], [invited, null], [randomUUID(), null]] as const) {
      await t.db.asPerson(person, async (tx) => {
        await tx.query(`SELECT set_config('pulse.org_id', $1, true)`, [p.org]);
        expect(await tx.query('SELECT app.current_org() AS org')).toEqual([{ org }]);
        expect(await tx.query('SELECT id FROM orgs WHERE id = $1', [p.org])).toEqual([]);
        expect(await tx.query('SELECT id FROM persons WHERE org_id = $1', [p.org])).toEqual([]);
      });
    }
  });

  it('gives an invited or removed admin no admin rights', async () => {
    expect(await isAdmin(p.priya)).toBe(true);
    expect(await isAdmin(p.junior)).toBe(false);
    const second = randomUUID();
    await t.db.asOrg(p.org, (tx) =>
      insert(tx, 'persons', { id: second, org_id: p.org, email: `adm-${p.tag}@a.test`, status: 'invited', is_admin: true }),
    );
    // R16: another active admin, so that priya can be removed at all.
    await asOrg(p.org, 'UPDATE persons SET is_admin = true WHERE id = $1', [p.eng]);
    await setStatus(p.priya, 'removed');
    for (const person of [second, p.priya]) {
      expect(await isAdmin(person)).toBe(false);
      expect(await levels(person)).toEqual([0, 0, 0]);
      expect(await adminRows(person, 'admin_metrics')).toBe('[]');
      expect(await adminRows(person, 'admin_ask_log')).toBe('[]');
      for (const table of ['audit_log', 'grants', 'groups']) {
        expect(await asPerson(person, `SELECT org_id FROM ${table}`), table).toEqual([]);
      }
      expect(await asPerson(person, 'SELECT id FROM connections')).toEqual([]);
    }
  });
});

describe('app.create_org (R3)', () => {
  it('creates the organization, its settings, the admin and an audit row', async () => {
    const email = `founder-${p.tag}@c.test`;
    const { org, admin } = await createOrg(t.db, 'Fresh', email, 'Asha Founder');
    await t.db.asOrg(org, async (tx) => {
      expect(await tx.query('SELECT name FROM orgs')).toEqual([{ name: 'Fresh' }]);
      expect(await tx.query('SELECT ai_enabled, ai_monthly_cap_usd::float8 AS cap FROM app_settings')).toEqual([
        { ai_enabled: true, cap: 20 },
      ]);
      expect(await tx.query('SELECT id, email, name, status, is_admin FROM persons')).toEqual([
        { id: admin, email, name: 'Asha Founder', status: 'active', is_admin: true },
      ]);
      expect((await tx.query('SELECT action FROM audit_log')).length).toBeGreaterThan(0);
    });
  });

  it('refuses an unverified account and leaves nothing behind', async () => {
    const account = await createAccount(t.db, `unverified-${p.tag}@c.test`, false);
    const counts = async () =>
      (
        await ownerQuery(
          t.ownerUrl,
          `SELECT (SELECT count(*) FROM orgs) AS orgs, (SELECT count(*) FROM persons) AS persons,
             (SELECT count(*) FROM app_settings) AS settings, (SELECT count(*) FROM audit_log) AS audit`,
        )
      ).rows[0];
    const before = await counts();
    const error = await asPlatform(`SELECT app.create_org('Nope', $1)`, [account]).then(
      () => null,
      (e: { code: string }) => e,
    );
    expect(error).not.toBeNull();
    expect(['42883', '42P01', '3F000']).not.toContain(error!.code);
    expect(await counts()).toEqual(before);
  });

  it('cannot be called by pulse_user or pulse_org', async () => {
    const account = await createAccount(t.db, `other-${p.tag}@c.test`);
    const sql = `SELECT app.create_org('Nope', $1)`;
    await expect(asPerson(p.priya, sql, [account])).rejects.toMatchObject({ code: '42501' });
    await expect(asOrg(p.org, sql, [account])).rejects.toMatchObject({ code: '42501' });
    await expect(asPlatform(sql, [account])).resolves.toHaveLength(1);
  });
});

describe('pulse_platform (R2, R11)', () => {
  it.each([
    ['metrics', 'name'],
    ['metrics', 'description'],
    ['datapoints', 'value'],
    ['rollups_daily', 'avg'],
    ['persons', 'name'],
    ['outbox', 'payload'],
    ['connections', 'credentials_encrypted'],
    ['slack_workspaces', 'bot_token_encrypted'],
    ['ask_log', 'question'],
    ['ask_log', 'reply'],
  ])('cannot read %s.%s', async (table, col) => {
    await expect(asPlatform(`SELECT ${col} FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
  });

  it.each([
    ['orgs', 'id'],
    ['metrics', 'id, org_id'],
    ['connections', 'id, org_id, status'],
    ['metric_sources', 'org_id, metric_id, connection_id, next_run_at, lease_until'],
    ['persons', 'id, org_id, account_id, email, status, invite_token_hash, invite_expires_at, time_zone, digest_time'],
    ['outbox', 'id, org_id, kind, status, not_before, claimed_at, attempts'],
    ['slack_workspaces', 'org_id, team_id'],
  ])('can read the routing columns of %s', async (table, cols) => {
    const key = table === 'orgs' ? 'id' : 'org_id';
    expect((await asPlatform(`SELECT ${cols} FROM ${table} WHERE ${key} = $1`, [p.org])).length).toBeGreaterThan(0);
  });

  it.each(['UPDATE metrics SET org_id = org_id', 'UPDATE persons SET org_id = org_id', 'DELETE FROM grants'])(
    'cannot write tenant data: %s',
    async (sql) => {
      await expect(asPlatform(sql)).rejects.toMatchObject({ code: '42501' });
    },
  );
});
