import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError, Forbidden, NotFound, parseBody, parseRequest, reply } from '../../src/contracts/access.ts';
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

/** Everything written to the log while `run` runs. */
async function logged<T>(run: () => Promise<T>) {
  let out = '';
  const take = (...args: unknown[]) => void (out += `${args.join(' ')}\n`);
  const spies = [vi.spyOn(console, 'log').mockImplementation(take), vi.spyOn(console, 'error').mockImplementation(take)];
  try {
    return { result: await run(), out };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

it("logs ApiError('internal') (R48)", async () => {
  const { result, out } = await logged(() =>
    thrown(() => {
      throw new ApiError('internal');
    }),
  );
  expect(result).toEqual({ status: 500, body: { error: 'internal' } });
  expect(out).toContain('"level":"error"');
});

describe('reply (R43)', () => {
  const send = (route: Parameters<typeof reply>[1], data: unknown) =>
    logged(async () => {
      const { app } = testApp();
      app.get('/test', (c) => reply(c, route, data));
      const res = await app.request('/test');
      return { status: res.status, type: res.headers.get('content-type'), body: await res.text() };
    });
  const workspace = {
    id: '5f0c1d9e-1111-4222-8333-944455556666',
    teamId: 'T1',
    name: 'Acme',
    installedBy: 'Priya',
    createdAt: new Date('2026-12-22T10:11:12.345Z'),
    removedAt: null,
  };
  const me = { email: 'a@b.test', name: 'A', person: null, orgs: [], slackLinked: false };

  it('sends a matching body, with dates as the contract writes them', async () => {
    const { result } = await send('GET /api/admin/slack', { configured: true, workspaces: [workspace] });
    expect(result.status).toBe(200);
    expect(result.type).toContain('application/json');
    expect(JSON.parse(result.body)).toEqual({ configured: true, workspaces: [{ ...workspace, createdAt: '2026-12-22T10:11:12.345Z' }] });
  });

  it.each([
    ['an extra field', 'GET /api/admin/slack', { configured: true, workspaces: [{ ...workspace, botToken: 'xoxb-must-not-leak' }] }],
    ['an extra top-level field', 'GET /api/me', { ...me, passwordHash: 'must-not-leak' }],
    ['a wrong field', 'GET /api/me', { ...me, slackLinked: 'must-not-leak' }],
    ['a missing field', 'GET /api/me', { email: 'must-not-leak' }],
  ] as const)('answers a fixed 500 for %s, and no value gets out', async (_name, route, data) => {
    const { result, out } = await send(route, data);
    expect(result.status).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ error: 'internal' });
    expect(out).toContain(route);
    expect(out).not.toContain('must-not-leak');
  });

  it('names the field that is wrong in the log', async () => {
    const { out } = await send('GET /api/me', { ...me, slackLinked: 'must-not-leak' });
    expect(out).toContain('slackLinked');
  });
});

describe('parseBody (R46)', () => {
  const post = (body: string) =>
    logged(async () => {
      const { app } = testApp();
      app.post('/test', async (c) => c.json(await parseBody(c, api['POST /auth/login'].request)));
      const res = await app.request('/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      return { status: res.status, body: (await res.json()) as unknown };
    });

  it('gives the route the validated body', async () => {
    const { result } = await post('{"email":" A@B.test ","password":"x"}');
    expect(result).toEqual({ status: 200, body: { email: 'a@b.test', password: 'x' } });
  });

  it.each(['{"password":hunter2-secret}', '{"email":"a@b.test","password":"hunter2-secret"', 'hunter2-secret', ''])(
    'answers invalid for the broken body %j and logs nothing of it',
    async (body) => {
      const { result, out } = await post(body);
      expect(result).toEqual({ status: 400, body: { error: 'invalid' } });
      expect(out).not.toContain('hunter');
    },
  );

  it('answers invalid for JSON the schema refuses', async () => {
    const { result } = await post('{"email":"nope","password":"x"}');
    expect(result).toEqual({ status: 400, body: { error: 'invalid' } });
  });
});
