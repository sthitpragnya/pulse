import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountVars } from '../../src/contracts/session.ts';
import { testApp, type SignedIn } from '../helpers/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { seedPersonas, type Personas } from '../helpers/seed.ts';

let t: TestDb;
let p: Personas;
beforeAll(async () => {
  t = await createTestDb();
  p = await seedPersonas(t.db);
});
afterAll(() => t?.drop());

const junior = () => ({ accountId: randomUUID(), personId: p.junior, orgId: p.org });
const noOrg = (): AccountVars => ({ accountId: randomUUID(), personId: null, orgId: null });

function app(as: SignedIn) {
  const { app, deps } = testApp({ db: t.db, as });
  app.get('/test/person', deps.session.requirePerson, async (c) => {
    const rows = await deps.db.asPerson(c.var.personId, (tx) => tx.query('SELECT app.current_org() AS org'));
    return c.json({ ...c.var, rows });
  });
  app.get('/test/account', deps.session.requireAccount, (c) => c.json({ ...c.var }));
  return app;
}
const get = async (as: SignedIn, path: string) => {
  const res = await app(as).request(path);
  return [res.status, await res.json()];
};
const signedOut = [401, { error: 'unauthenticated' }];

describe('requirePerson (R27)', () => {
  it('gives the route the signed-in person', async () => {
    const who = junior();
    expect(await get(who, '/test/person')).toEqual([200, { ...who, rows: [{ org: p.org }] }]);
  });

  it('answers 401 without a session or without a chosen organization', async () => {
    expect(await get(null, '/test/person')).toEqual(signedOut);
    expect(await get(noOrg(), '/test/person')).toEqual(signedOut);
  });
});

describe('requireAccount (R27)', () => {
  it('lets an account in with or without an organization', async () => {
    for (const who of [noOrg(), junior()]) expect(await get(who, '/test/account')).toEqual([200, who]);
  });

  it('answers 401 without a session', async () => {
    expect(await get(null, '/test/account')).toEqual(signedOut);
  });
});
