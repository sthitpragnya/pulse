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
});

describe('development mailer', () => {
  it('refuses in production and logs nothing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const info = vi.spyOn(log, 'info');
    await expect(devMailer.send('a@b.test', 'Sign in', 'https://link')).rejects.toThrow(/production/);
    expect(info).not.toHaveBeenCalled();
  });
});
