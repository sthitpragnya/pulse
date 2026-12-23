// The web server as a whole: its pages in production, and one Ask behind web and Slack.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../src/contracts/deps.ts';
import { paths } from '../../src/contracts/paths.ts';
import { createApp } from '../../src/server/app.ts';
import { createTestDb, type TestDb } from '../helpers/db.ts';
import { seedPersonas } from '../helpers/seed.ts';
import { slack } from '../slack/helpers.ts';
import { model } from './outside.ts';
import { type App, connectSlack, request, signIn, slackUser, wire } from './world.ts';

vi.mock('@slack/web-api', async (original) => (await import('../slack/fake.ts')).mockWebApi(await original()));

let t: TestDb;
let deps: AppDeps;
let app: App;
let dir: string;
let pages: App;
beforeAll(async () => {
  t = await createTestDb();
  ({ deps, app } = wire(t));
  dir = await mkdtemp(join(tmpdir(), 'pulse-web-'));
  await mkdir(join(dir, 'web/assets'), { recursive: true });
  await writeFile(join(dir, 'web/index.html'), '<!doctype html><title>The page</title>');
  await writeFile(join(dir, 'web/assets/app.js'), 'console.log("the script")');
  await writeFile(join(dir, 'secret.txt'), 'not for the web');
  pages = createApp(deps, join(dir, 'web'));
});
afterAll(async () => {
  await t?.drop();
  if (dir) await rm(dir, { recursive: true });
});

describe('with the built pages', () => {
  const page = async (path: string) => {
    const res = await pages.request(path);
    expect(res.status, path).toBe(200);
    expect(res.headers.get('content-type'), path).toMatch(/^text\/html/);
    expect(await res.text(), path).toContain('The page');
  };
  const missing = async (method: string, path: string) => {
    const res = await pages.request(path, { method });
    expect(res.status, `${method} ${path}`).toBe(404);
    expect(await res.json(), `${method} ${path}`).toEqual({ error: 'not_found' });
  };

  it('answers index.html for every page and for unknown page paths', async () => {
    for (const path of Object.values(paths)) await page(path.replace(':id', '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'));
    await page('/no/such/page?x=1');
  });

  it('serves the files beside it', async () => {
    const res = await pages.request('/assets/app.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(await res.text()).toContain('the script');
  });

  it('lets browsers keep hashed files, but always ask for the page', async () => {
    const kept = async (path: string) => (await pages.request(path)).headers.get('cache-control');
    expect(await kept('/assets/app.js')).toBe('public, max-age=31536000, immutable');
    for (const path of ['/', '/index.html', '/explore']) expect(await kept(path), path).toBe('no-cache');
    // A file that is missing now may come with the next version.
    for (const path of ['/assets/gone.js', '/api/home', '/healthz']) expect(await kept(path), path).toBeNull();
  });

  it('sends the safety headers with everything', async () => {
    for (const path of ['/', '/explore', '/assets/app.js', '/assets/gone.js', '/api/home', '/api/nope', '/auth/google']) {
      const { headers } = await pages.request(path);
      expect(headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(headers.get('x-frame-options'), path).toBe('DENY');
      expect(headers.get('referrer-policy'), path).toBe('same-origin');
      const policy = headers.get('content-security-policy') ?? '';
      for (const rule of ["default-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"]) expect(policy, path).toContain(rule);
      expect(policy, 'no scripts written into a page').not.toMatch(/script-src|unsafe-eval|default-src[^;]*unsafe/);
    }
  });

  it('keeps unknown API, sign-in and Slack paths as a JSON 404', async () => {
    for (const path of ['/api', '/api/nope', '/api/metrics/x/y/z', '/auth', '/auth/nope', '/slack/nope']) {
      for (const method of ['GET', 'POST']) await missing(method, path);
    }
    await missing('POST', '/explore');
  });

  it('leaves the real routes alone', async () => {
    expect(await (await pages.request('/healthz')).json()).toEqual({ ok: true });
    const res = await pages.request('/api/home');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthenticated' });
  });

  it('serves nothing outside its directory', async () => {
    for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/..%5csecret.txt', '//secret.txt']) {
      expect(await (await pages.request(path)).text(), path).not.toContain('not for the web');
    }
  });
});

it('has no pages without the directory: Vite serves them in development', async () => {
  expect((await app.request('/explore')).status).toBe(404);
});

it('shares one Ask between web and Slack, so their limits count together', async () => {
  const p = await seedPersonas(t.db);
  await connectSlack(t.db, p.org, p.priya, p.team);
  const [row] = await t.db.asOrg(p.org, (tx) => tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [p.junior]));
  const inSlack = slackUser(app, p.team, row!.email);
  const cookie = await signIn(t.db, p.junior);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  model.before = () => held;
  // Three at once is the most one person may have.
  const web = [1, 2, 3].map((n) => request(app, cookie, 'POST', '/api/ask', { question: `how are we doing ${n}?` }));
  try {
    await vi.waitFor(() => expect(model.requests).toHaveLength(3), { timeout: 10_000 });
    await inSlack.dm('and now?');
    const answers = slack.calls.filter((c) => c.method === 'chat.update' && c.args.channel === inSlack.dmChannel);
    expect(answers.map((c) => c.args.text)).toEqual([expect.stringContaining('still answering')]);
  } finally {
    release();
  }
  for (const res of web) expect((await res).status).toBe(200);
});
