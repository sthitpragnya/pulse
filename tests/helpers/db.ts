import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createDb, type Db } from '../../src/lib/db.ts';
import { migrate } from '../../src/lib/migrate.ts';

const OWNER = process.env.DATABASE_OWNER_URL ?? 'postgres://pulse_owner:pulse_owner@127.0.0.1:5440/pulse';
const APP = process.env.DATABASE_URL ?? 'postgres://pulse_app:pulse_app@127.0.0.1:5440/pulse';

function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.href;
}

export async function ownerQuery(url: string, sql: string) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

export type TestDb = { db: Db; ownerUrl: string; appUrl: string; drop(): Promise<void> };

/** A fresh database with all migrations applied. */
export async function createTestDb(): Promise<TestDb> {
  const name = `pulse_test_${randomBytes(8).toString('hex')}`;
  const ownerUrl = withDatabase(OWNER, name);
  const appUrl = withDatabase(APP, name);
  const dropDatabase = async () => {
    await ownerQuery(OWNER, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  };
  await ownerQuery(OWNER, `CREATE DATABASE ${name}`);
  try {
    await migrate(ownerUrl);
  } catch (error) {
    await dropDatabase();
    throw error;
  }
  const db = createDb(appUrl);
  return {
    db,
    ownerUrl,
    appUrl,
    async drop() {
      await db.close();
      await dropDatabase();
    },
  };
}
