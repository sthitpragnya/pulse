// R103: how the database connections are shared.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Tx } from '../../src/lib/db.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { seedPersonas } from '../helpers/seed.ts';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());

const one = (tx: Tx) => tx.query('SELECT 1');
const soon = <T>(work: Promise<T>) =>
  Promise.race([work.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 1500))]);
/** Transactions that stay open until released. */
function hold(n: number, open: (fn: () => Promise<void>) => Promise<void>) {
  let release!: () => void;
  const until = new Promise<void>((resolve) => (release = resolve));
  let inside = 0;
  const all = Promise.all(Array.from({ length: n }, () => open(async () => (inside++, until))));
  return { inside: () => inside, end: () => (release(), all) };
}

it('leaves room for others when one organization, or all of them, ask for more than there is', async () => {
  const p = await seedPersonas(t.db);
  const people = [p.priya, p.eng, p.pm, p.rev, p.junior];
  const busy = hold(60, (fn) => t.db.asOrg(p.org, fn));
  expect(await soon(t.db.asOrg(p.otherOrg, one))).toBe('done');
  expect(await soon(t.db.asPerson(p.outsider, one))).toBe('done');
  expect(busy.inside()).toBeLessThan(20);
  // Its people count with it.
  const theirs = people.map((id) => t.db.asPerson(id, one));
  expect(await soon(Promise.race(theirs))).toBe('waiting');

  const crowd = hold(60, (fn) => t.db.asOrg(crypto.randomUUID(), fn));
  expect(await soon(t.db.asPlatform(one))).toBe('done');
  await Promise.all([busy.end(), crowd.end(), ...theirs]);
  expect(await soon(t.db.asOrg(p.org, one))).toBe('done');
});

it('leaves room for organizations when transactions without one use all of theirs', async () => {
  const busy = hold(60, (fn) => t.db.asPlatform(fn));
  expect(await soon(t.db.asOrg(crypto.randomUUID(), one))).toBe('done');
  await busy.end();
});

it('lets every transaction of a full organization open one without an organization inside', async () => {
  const org = crypto.randomUUID();
  await Promise.all(Array.from({ length: 60 }, () => t.db.asOrg(org, () => t.db.asPlatform(one))));
});

it('gives up after 10 seconds without a place, and goes on afterwards', async () => {
  const org = crypto.randomUUID();
  const busy = hold(12, (fn) => t.db.asOrg(org, fn));
  await expect(t.db.asOrg(org, one)).rejects.toThrow('no database connection became free');
  await busy.end();
  expect(await soon(t.db.asOrg(org, one))).toBe('done');
});
