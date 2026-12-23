// scripts/seed-demo.ts, run as `npm run seed-demo` runs it.
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { ok, request, signIn, wire } from './world.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

function seed(nodeEnv: string) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [new URL('../../scripts/seed-demo.ts', import.meta.url).pathname], {
    env: { PATH: process.env.PATH!, NODE_ENV: nodeEnv, DATABASE_URL: t.appUrl, PULSE_MASTER_KEY: process.env.PULSE_MASTER_KEY!, PULSE_BASE_URL: 'https://pulse.example.com' },
    encoding: 'utf8',
  });
  return { status, output: stdout + stderr };
}
const count = async () => (await t.db.asPlatform((tx) => tx.query('SELECT id FROM orgs'))).length;

it('fills an empty development database once, and never one in production', async () => {
  expect(seed('production')).toMatchObject({ status: 1, output: expect.stringContaining('for development only') });
  expect(await count()).toBe(0);

  const first = seed('development');
  expect(first, first.output).toMatchObject({ status: 0, output: expect.stringContaining('/auth/dev?email=mara@fernhill.test') });
  const { app } = wire(t);
  const home = async (email: string) => {
    const [row] = await t.db.asPlatform((tx) => tx.query<{ id: string }>('SELECT id FROM persons WHERE email = $1', [email]));
    return ok(request(app, await signIn(t.db, row!.id), 'GET', '/api/home'));
  };
  expect(await home('mara@fernhill.test')).toEqual({ alerts: [], metrics: [] });
  expect((await home('ines@fernhill.test')).metrics).toHaveLength(3);
  const owner = await home('tomas@fernhill.test');
  expect(owner.alerts).toHaveLength(1);
  expect(owner.metrics).toHaveLength(4);
  for (const m of owner.metrics) expect(m.spark, m.name).toHaveLength(30);

  expect(seed('development')).toMatchObject({ status: 1, output: expect.stringContaining('already holds an organization') });
  expect(await count()).toBe(1);
});
