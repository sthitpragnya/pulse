import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/contracts/api.ts';
import { hhmm, type Db } from '../../src/lib/db.ts';
import { migrate } from '../../src/lib/migrate.ts';
import { createTestDb, ownerQuery, type TestDb } from '../helpers/db.ts';
import { seedPersonas, type Personas } from '../helpers/seed.ts';

type Ctx = { role: string; person: string | null; org: string | null; pid: number };
type Tx = Parameters<Parameters<Db['asPlatform']>[0]>[0];

const context = async (tx: Tx) =>
  (
    await tx.query<Ctx>(`SELECT current_user AS role, pg_backend_pid() AS pid,
      current_setting('pulse.person_id', true) AS person, current_setting('pulse.org_id', true) AS org`)
  )[0]!;

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
  await ownerQuery(
    t.ownerUrl,
    `CREATE TABLE public.probe (v text); GRANT SELECT, INSERT ON public.probe TO pulse_platform`,
  );
  await ownerQuery(
    t.ownerUrl,
    `CREATE TABLE public.deferred (v int UNIQUE DEFERRABLE INITIALLY DEFERRED);
     GRANT INSERT ON public.deferred TO pulse_user, pulse_org, pulse_platform`,
  );
});
afterAll(async () => {
  await t?.drop();
});

describe('wrappers', () => {
  it('asPerson runs as pulse_user with pulse.person_id set', async () => {
    const id = randomUUID();
    expect(await t.db.asPerson(id, context)).toMatchObject({ role: 'pulse_user', person: id });
  });

  it('asOrg runs as pulse_org with pulse.org_id set', async () => {
    const id = randomUUID();
    expect(await t.db.asOrg(id, context)).toMatchObject({ role: 'pulse_org', org: id });
  });

  it('asPlatform runs as pulse_platform', async () => {
    expect(await t.db.asPlatform(context)).toMatchObject({ role: 'pulse_platform' });
  });

  it('passes query parameters', async () => {
    const rows = await t.db.asPlatform((tx) => tx.query<{ v: string }>('SELECT $1::text AS v', ["a'b"]));
    expect(rows).toEqual([{ v: "a'b" }]);
  });

  it('refuses several statements in one call', async () => {
    await expect(
      t.db.asPlatform((tx) => tx.query(`COMMIT; SET pulse.org_id = 'x'`)),
    ).rejects.toMatchObject({ code: '42601' });
    expect((await t.db.asPlatform(context)).org ?? '').toBe('');
  });

  it('leaves no setting behind on the same pooled connection', async () => {
    for (const first of [
      () => t.db.asPerson(randomUUID(), context),
      () => t.db.asOrg(randomUUID(), context),
    ]) {
      const before = await first();
      const after = await t.db.asPlatform(context);
      expect(after.pid).toBe(before.pid);
      expect(after.person ?? '').toBe('');
      expect(after.org ?? '').toBe('');
    }
  });

  const failures: [string, (tx: Tx) => Promise<unknown>, object][] = [
    [
      'the callback throws',
      async () => {
        throw new Error('boom');
      },
      { message: 'boom' },
    ],
    // Both inserts succeed; only the COMMIT fails.
    [
      'COMMIT fails on a deferred constraint',
      (tx) => tx.query('INSERT INTO public.deferred VALUES (1), (1)'),
      { code: '23505' },
    ],
  ];

  it.each(failures)('leaves a clean pooled connection after %s', async (_name, fail, error) => {
    for (const [wrap, role] of [
      [(fn: (tx: Tx) => Promise<unknown>) => t.db.asPerson(randomUUID(), fn), 'pulse_user'],
      [(fn: (tx: Tx) => Promise<unknown>) => t.db.asOrg(randomUUID(), fn), 'pulse_org'],
    ] as const) {
      let pid = 0;
      await expect(
        wrap(async (tx) => {
          pid = (await context(tx)).pid;
          await fail(tx);
        }),
        role,
      ).rejects.toMatchObject(error);
      const after = await t.db.asPlatform(context);
      expect(after).toMatchObject({ pid, role: 'pulse_platform' });
      expect(after.person ?? '').toBe('');
      expect(after.org ?? '').toBe('');
    }
  });

  it('commits on success and rolls back on a throw', async () => {
    await t.db.asPlatform((tx) => tx.query(`INSERT INTO public.probe VALUES ('kept')`));
    await expect(
      t.db.asPlatform(async (tx) => {
        await tx.query(`INSERT INTO public.probe VALUES ('lost')`);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const rows = await t.db.asPlatform((tx) => tx.query<{ v: string }>('SELECT v FROM public.probe'));
    expect(rows).toEqual([{ v: 'kept' }]);
  });
});

describe('roles and migrations', () => {
  it('refuses a query on the bare pulse_app login with 42501', async () => {
    const client = new pg.Client({ connectionString: t.appUrl });
    await client.connect();
    try {
      await expect(client.query('SELECT v FROM public.probe')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.end();
    }
  });

  it('creates roles with no superuser or BYPASSRLS, and a NOINHERIT login', async () => {
    const { rows } = await ownerQuery(
      t.ownerUrl,
      `SELECT rolname, rolsuper, rolbypassrls, rolcanlogin, rolinherit FROM pg_roles
       WHERE rolname IN ('pulse_app','pulse_user','pulse_org','pulse_platform') ORDER BY rolname`,
    );
    expect(rows.map((r) => r.rolname)).toEqual(['pulse_app', 'pulse_org', 'pulse_platform', 'pulse_user']);
    expect(rows.every((r) => !r.rolsuper && !r.rolbypassrls)).toBe(true);
    expect(rows[0]).toMatchObject({ rolcanlogin: true, rolinherit: false });
  });

  // Rolled back, so the cluster-wide roles never change for anyone else.
  it.each([
    'ALTER ROLE pulse_app SUPERUSER',
    'ALTER ROLE pulse_user BYPASSRLS',
    'GRANT pg_monitor TO pulse_user',
    'GRANT pg_monitor TO pulse_org',
    'GRANT pg_monitor TO pulse_platform',
  ])('0000_roles.sql refuses to run after %s', async (change) => {
    const sql = await readFile(new URL('../../db/migrations/0000_roles.sql', import.meta.url), 'utf8');
    // Only a superuser can make these changes. Set DATABASE_SUPERUSER_URL when the owner is not one (R13).
    const owner = new URL(t.ownerUrl);
    const url = new URL(process.env.DATABASE_SUPERUSER_URL ?? t.ownerUrl);
    url.pathname = owner.pathname;
    const client = new pg.Client({ connectionString: url.href });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(change);
      await client.query(`SET LOCAL ROLE ${owner.username}`);
      await expect(client.query(sql)).rejects.toThrow(/unsafe role/);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  it('tracks each migration once in schema_migrations', async () => {
    await migrate(t.ownerUrl);
    const { rows } = await ownerQuery(t.ownerUrl, 'SELECT name FROM schema_migrations ORDER BY name');
    const names = rows.map((r) => r.name);
    expect(names).toContain('0000_roles.sql');
    expect(new Set(names).size).toBe(names.length);
  });

  it('creates several test databases at once (R1)', async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => createTestDb()));
    await Promise.all(results.map((r) => (r.status === 'fulfilled' ? r.value.drop() : undefined)));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
  }, 120_000);
});

describe('database values fit the contracts (R45)', () => {
  let p: Personas;
  beforeAll(async () => {
    p = await seedPersonas(t.db);
  });

  it('reads numeric as a number', async () => {
    await t.db.asOrg(p.org, (tx) => tx.query('UPDATE app_settings SET ai_monthly_cap_usd = 12.5'));
    const [s] = await t.db.asOrg(p.org, (tx) =>
      tx.query<{ on: boolean; cap: number }>('SELECT ai_enabled AS on, ai_monthly_cap_usd AS cap FROM app_settings'),
    );
    expect(s!.cap).toBe(12.5);
    const settings = { aiEnabled: s!.on, aiMonthlyCapUsd: s!.cap };
    expect(api['PATCH /api/admin/settings'].response.parse(settings)).toEqual(settings);

    const [log] = await t.db.asPerson(p.junior, (tx) =>
      tx.query<{ cost: number }>('SELECT cost_usd AS cost FROM ask_log'),
    );
    expect(log!.cost).toBe(0);
  });

  it('keeps a date as its text, whatever the time zone of the process', async () => {
    vi.stubEnv('TZ', 'Asia/Kolkata');
    try {
      expect(new Date(2026, 11, 1).getTimezoneOffset()).toBe(-330); // the zone took effect
      const sql = 'SELECT day FROM rollups_daily WHERE metric_id = $1';
      expect(await t.db.asOrg(p.org, (tx) => tx.query(sql, [p.signups]))).toEqual([{ day: '2026-12-01' }]);
      expect(await t.db.asPerson(p.junior, (tx) => tx.query(sql, [p.signups]))).toEqual([{ day: '2026-12-01' }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('gives a database time as HH:MM', async () => {
    const [row] = await t.db.asPerson(p.junior, (tx) =>
      tx.query<{ id: string; org: string; zone: string; at: string }>(
        'SELECT id, org_id AS org, time_zone AS zone, digest_time AS at FROM persons WHERE id = $1',
        [p.junior],
      ),
    );
    const digestTime = hhmm(row!.at);
    expect(digestTime).toBe('09:00');
    const me = {
      email: 'a@b.test',
      name: 'A',
      person: { id: row!.id, orgId: row!.org, isAdmin: false, timeZone: row!.zone, digestTime },
      orgs: [],
      slackLinked: false,
    };
    expect(api['GET /api/me'].response.safeParse(me).success).toBe(true);
    expect(hhmm('23:59:59.999')).toBe('23:59');
    expect(hhmm('07:05')).toBe('07:05');
  });
});
