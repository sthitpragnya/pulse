import { HTTPException } from 'hono/http-exception';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../../src/lib/log.ts';
import { devMailer } from '../../src/lib/mailer.ts';
import { createApp, type AppDeps } from '../../src/server/app.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('web app', () => {
  it('answers /healthz', async () => {
    const res = await createApp({} as AppDeps).request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('logs an unhandled error through log.error and returns no internals', async () => {
    let out = '';
    vi.spyOn(console, 'error').mockImplementation((...args) => void (out += args.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' ')));
    const app = createApp({} as AppDeps);
    app.get('/boom', () => {
      throw Object.assign(new Error('insert failed'), { detail: 'Key (email)=(a@b.test)' });
    });
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal' }); // R30
    expect(JSON.parse(out)).toMatchObject({ msg: 'request failed', error: { message: 'insert failed' } });
    expect(out).not.toContain('a@b.test');
  });

  it('keeps the status of an HTTPException in the common body (R30)', async () => {
    const app = createApp({} as AppDeps);
    app.get('/no', () => {
      throw new HTTPException(403, { message: 'not yours' });
    });
    const res = await app.request('/no');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'forbidden' });
  });
});

describe('development mailer', () => {
  it.each([undefined, '', 'prod', 'Development'])('refuses when NODE_ENV is %j', async (value) => {
    vi.stubEnv('NODE_ENV', value);
    await expect(devMailer.send('a@b.test', 'Sign in', 'https://link')).rejects.toThrow(/production/);
  });

  it.each(['development', 'test'])('logs when NODE_ENV is %s', async (value) => {
    vi.stubEnv('NODE_ENV', value);
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    await devMailer.send('a@b.test', 'Sign in', 'https://link');
    expect(info).toHaveBeenCalledOnce();
  });

  it('refuses in production and logs nothing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const info = vi.spyOn(log, 'info');
    await expect(devMailer.send('a@b.test', 'Sign in', 'https://link')).rejects.toThrow(/production/);
    expect(info).not.toHaveBeenCalled();
  });
});
