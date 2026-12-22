import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError, Forbidden, NotFound, parseRequest } from '../../src/contracts/access.ts';
import { api } from '../../src/contracts/api.ts';
import { testApp } from '../helpers/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { insert, seedPersonas, type Personas } from '../helpers/seed.ts';

let t: TestDb;
let p: Personas;
beforeAll(async () => {
  t = await createTestDb();
  p = await seedPersonas(t.db);
});
afterAll(() => t?.drop());

/** Status and body of a route that throws. */
async function thrown(fail: () => unknown) {
  const { app } = testApp();
  app.get('/test', async (c) => {
    await fail();
    return c.text('ok');
  });
  const res = await app.request('/test');
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const CODES = [
  ['invalid', 400],
  ['unauthenticated', 401],
  ['forbidden', 403],
  ['not_found', 404],
  ['conflict', 409],
  ['last_admin', 409],
  ['rate_limited', 429],
  ['internal', 500],
] as const;

describe('error bodies (R30)', () => {
  it.each(CODES)('%s is answered with %d', async (code, status) => {
    const fail = (message?: string) => () => {
      throw new ApiError(code, message);
    };
    expect(await thrown(fail())).toEqual({ status, body: { error: code } });
    expect(await thrown(fail('Try another name'))).toEqual({ status, body: { error: code, message: 'Try another name' } });
  });

  it('maps NotFound and Forbidden, which are ApiErrors', async () => {
    expect(new NotFound()).toBeInstanceOf(ApiError);
    expect(new Forbidden()).toBeInstanceOf(ApiError);
    const throws = (e: Error) => () => {
      throw e;
    };
    expect(await thrown(throws(new NotFound()))).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(await thrown(throws(new Forbidden()))).toEqual({ status: 403, body: { error: 'forbidden' } });
  });

  it('answers an unknown path in the same shape', async () => {
    const res = await testApp().app.request('/api/no-such-thing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });

  it('keeps the detail of a database error out of the body', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A duplicate group name: Postgres quotes the row in the error's detail.
    const answer = await thrown(() => t.db.asOrg(p.org, (tx) => insert(tx, 'groups', { org_id: p.org, name: 'Engineering' })));
    log.mockRestore();
    expect(answer).toEqual({ status: 500, body: { error: 'internal' } });
  });
});

describe('parseRequest (R30)', () => {
  const login = api['POST /auth/login'].request;

  it('returns what the schema makes of a good request', () => {
    expect(parseRequest(login, { email: ' A@B.test ', password: 'x' })).toEqual({ email: 'a@b.test', password: 'x' });
    expect(parseRequest(z.object({ n: z.coerce.number() }), { n: '3' })).toEqual({ n: 3 });
  });

  it.each([undefined, null, {}, { email: 'nope', password: 'x' }])('answers 400 invalid for %j', async (input) => {
    const answer = await thrown(() => parseRequest(login, input));
    expect(answer.status).toBe(400);
    expect(answer.body.error).toBe('invalid');
    expect(Object.keys(answer.body).filter((k) => k !== 'error' && k !== 'message')).toEqual([]);
  });

  it('does not repeat what was sent', async () => {
    const answer = await thrown(() => parseRequest(login, { email: 'hunter2-leak', password: 'x', 'hunter2-leak': 1 }));
    expect(answer.status).toBe(400);
    expect(JSON.stringify(answer.body)).not.toContain('hunter2-leak');
  });
});
