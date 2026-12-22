import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/lib/env.ts';
import { migrate } from '../../src/lib/migrate.ts';
import { createTestDb, ownerQuery } from '../helpers/db.ts';

const prod = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://x',
  PULSE_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
  PULSE_BASE_URL: 'https://pulse.example.com',
};

describe('loadEnv', () => {
  it.each(['localhost', ''])('refuses PULSE_ALLOW_PRIVATE_HOSTS=%j in production', (value) => {
    expect(() => loadEnv({ ...prod, PULSE_ALLOW_PRIVATE_HOSTS: value })).toThrow(/PULSE_ALLOW_PRIVATE_HOSTS/);
  });
});

describe('migrate', () => {
  it('runs a file once when two migrators start together', async () => {
    const t = await createTestDb();
    const name = `pulse_test_${randomBytes(8).toString('hex')}`;
    const url = new URL(t.ownerUrl);
    url.pathname = `/${name}`;
    try {
      await ownerQuery(t.ownerUrl, `CREATE DATABASE ${name}`);
      await Promise.all([migrate(url.href), migrate(url.href)]);
      const { rows } = await ownerQuery(url.href, 'SELECT name FROM schema_migrations ORDER BY name');
      const files = await readdir(new URL('../../db/migrations/', import.meta.url));
      expect(rows.map((r) => r.name)).toEqual(files.filter((f) => f.endsWith('.sql')).sort());
    } finally {
      await ownerQuery(t.ownerUrl, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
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
