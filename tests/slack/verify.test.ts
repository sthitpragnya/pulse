import * as nodeCrypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import * as f from './helpers.ts';

const compared = vi.hoisted(() => [] as [Buffer, Buffer][]);
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof nodeCrypto>();
  const timingSafeEqual = (a: any, b: any) => {
    compared.push([Buffer.from(a), Buffer.from(b)]);
    return actual.timingSafeEqual(a, b);
  };
  return { ...actual, timingSafeEqual, default: { ...actual, timingSafeEqual } };
});
vi.mock('@slack/web-api', async (original) => (await import('./fake.ts')).mockWebApi(await original()));

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t?.drop());
beforeEach(() => {
  f.resetSlack();
  compared.length = 0;
});

// Odd spacing and escapes: parsing and serialising again gives different bytes.
const challenge = '{ "type":"url_verification",  "challenge":"abc\\u0031" }';
const form = 'team_id=T1&user_id=U1&text=signups+last%20week';
const endpoints = [
  ['/slack/events', challenge, 'application/json'],
  ['/slack/commands', form, 'application/x-www-form-urlencoded'],
  ['/slack/interactions', 'payload=%7B%22type%22%3A%22block_actions%22%7D', 'application/x-www-form-urlencoded'],
] as const;

describe('request signatures', () => {
  it('accepts a request signed over the raw body', async () => {
    const res = await f.post(t, '/slack/events', challenge);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc1' });
  });

  it('accepts a timestamp 4 minutes old', async () => {
    const res = await f.post(t, '/slack/events', challenge, { timestamp: f.now() - 240 });
    expect(res.status).toBe(200);
  });

  it('refuses a signature over the re-serialised body', async () => {
    const timestamp = f.now();
    const signature = f.sign(JSON.stringify(JSON.parse(challenge)), timestamp);
    expect((await f.post(t, '/slack/events', challenge, { timestamp, signature })).status).toBe(401);
  });

  describe.each(endpoints)('%s', (path, body, contentType) => {
    const refused = async (over: Parameters<typeof f.post>[3], sent: string = body) => {
      const res = await f.post(t, path, sent, { contentType, ...over });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'unauthenticated' });
    };

    it('refuses a missing, wrong, short or foreign signature', async () => {
      const timestamp = f.now();
      await refused({ signature: null });
      await refused({ signature: '' });
      await refused({ signature: `v0=${'0'.repeat(64)}` });
      await refused({ signature: 'v0=abc' });
      await refused({ timestamp, signature: f.sign(body, timestamp, 'another-secret') });
    });

    it('refuses a changed body', async () => {
      const timestamp = f.now();
      await refused({ timestamp, signature: f.sign(body, timestamp) }, `${body} `);
    });

    it('refuses an old, future, missing or meaningless timestamp', async () => {
      await refused({ timestamp: f.now() - 301 - 5 });
      await refused({ timestamp: f.now() + 600 });
      await refused({ timestamp: null });
      await refused({ timestamp: 'soon' });
    });

    it('lets a correct signature through', async () => {
      const res = await f.post(t, path, body, { contentType });
      expect([401, 404]).not.toContain(res.status);
    });
  });

  it('compares with crypto.timingSafeEqual', async () => {
    const timestamp = f.now();
    const right = f.sign(challenge, timestamp);
    const wrong = `v0=${'a'.repeat(64)}`;
    expect((await f.post(t, '/slack/events', challenge, { timestamp, signature: wrong })).status).toBe(401);
    // Whatever encoding the code compares in, one side is the expected signature.
    const forms = [right, right.slice(3)].map((s) => Buffer.from(s).toString('hex')).concat(right.slice(3));
    expect(compared.some((pair) => pair.some((side) => forms.includes(side.toString('hex'))))).toBe(true);
  });
});

describe('body size', () => {
  it('refuses more than 1 MiB, however well signed', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'a'.repeat(1024 * 1024) });
    const res = await f.post(t, '/slack/events', body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid' });
  });
});

describe('events', () => {
  it('acts on a replayed event id only once', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    const body = f.uninstallEvent(team);
    f.killToken(team);
    expect((await f.post(t, '/slack/events', body)).status).toBe(200);
    await vi.waitFor(async () => expect((await f.workspaces(t, o))[0]!.removed_at).not.toBeNull());

    f.newToken(team);
    f.expectSuccess(await f.install(t, o, team));
    // Slack redelivers with the same event id; so does somebody replaying a captured request.
    f.slack.calls.length = 0;
    expect((await f.post(t, '/slack/events', body)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 500));
    expect(f.slack.of('auth.test')).toEqual([]); // not even looked into
    expect((await f.workspaces(t, o))[0]!.removed_at).toBeNull();
  });

  it('ignores an unsigned uninstall', async () => {
    const o = await f.newOrg(t);
    const team = await f.installed(t, o);
    const res = await f.post(t, '/slack/events', f.uninstallEvent(team), { signature: null });
    expect(res.status).toBe(401);
    await new Promise((r) => setTimeout(r, 300));
    expect((await f.workspaces(t, o))[0]!.removed_at).toBeNull();
  });

  it('accepts an event for a workspace it does not know', async () => {
    expect((await f.post(t, '/slack/events', f.uninstallEvent('TNOBODY'))).status).toBe(200);
  });
});
