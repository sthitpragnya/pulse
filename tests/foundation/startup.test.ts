import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/lib/env.ts';
import { migrate } from '../../src/lib/migrate.ts';
import { createTestDb, ownerQuery } from '../helpers/db.ts';

const prod = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://x',
  PULSE_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
};

describe('loadEnv', () => {
  it.each(['localhost', ''])('refuses PULSE_ALLOW_PRIVATE_HOSTS=%j in production', (value) => {
    expect(() => loadEnv({ ...prod, PULSE_ALLOW_PRIVATE_HOSTS: value })).toThrow(/PULSE_ALLOW_PRIVATE_HOSTS/);
  });
});

describe('migrate', () => {
  it('runs a file once when two migrators start together', async () => {
    const t = await createTestDb();
    try {
      await ownerQuery(t.ownerUrl, 'DELETE FROM schema_migrations');
      await Promise.all([migrate(t.ownerUrl), migrate(t.ownerUrl)]);
      const { rows } = await ownerQuery(t.ownerUrl, 'SELECT name FROM schema_migrations');
      expect(rows).toEqual([{ name: '0000_roles.sql' }]);
    } finally {
      await t.drop();
    }
  });

  it('refuses to commit a transaction whose error was swallowed', async () => {
    const t = await createTestDb();
    try {
      await expect(
        t.db.asPlatform(async (tx) => void (await tx.query('SELECT 1/0').catch(() => {}))),
      ).rejects.toThrow(/rolled back/);
    } finally {
      await t.drop();
    }
  });
});
