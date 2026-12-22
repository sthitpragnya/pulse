import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../src/lib/env.ts';
import { log } from '../../src/lib/log.ts';

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://pulse_app:pulse_app@127.0.0.1:5440/pulse',
  PULSE_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
};

describe('loadEnv', () => {
  it('accepts a minimal valid environment', () => {
    expect(() => loadEnv(base)).not.toThrow();
  });

  it('allows PULSE_DEV_LOGIN=1 outside production', () => {
    expect(() => loadEnv({ ...base, PULSE_DEV_LOGIN: '1' })).not.toThrow();
  });

  it('refuses PULSE_DEV_LOGIN=1 in production', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', PULSE_DEV_LOGIN: '1' })).toThrow(/PULSE_DEV_LOGIN/);
  });

  it.each([undefined, '', 'prod', 'Development'])('treats NODE_ENV=%j as production', (NODE_ENV) => {
    const env = { ...base, NODE_ENV };
    expect(loadEnv(env).production).toBe(true);
    expect(() => loadEnv({ ...env, PULSE_DEV_LOGIN: '1' })).toThrow(/PULSE_DEV_LOGIN/);
    expect(() => loadEnv({ ...env, PULSE_ALLOW_PRIVATE_HOSTS: 'localhost' })).toThrow(/PULSE_ALLOW_PRIVATE_HOSTS/);
  });

  it('allows dev-only settings when NODE_ENV=test', () => {
    const env = loadEnv({ ...base, NODE_ENV: 'test', PULSE_DEV_LOGIN: '1', PULSE_ALLOW_PRIVATE_HOSTS: 'localhost' });
    expect(env).toMatchObject({ production: false, devLogin: true, allowPrivateHosts: ['localhost'] });
  });

  it('names PULSE_MASTER_KEY when it is missing', () => {
    const { PULSE_MASTER_KEY: _, ...rest } = base;
    expect(() => loadEnv(rest)).toThrow(/PULSE_MASTER_KEY/);
  });

  it('refuses a PULSE_MASTER_KEY that is not 32 bytes', () => {
    const short = Buffer.alloc(16, 1).toString('base64');
    expect(() => loadEnv({ ...base, PULSE_MASTER_KEY: short })).toThrow(/PULSE_MASTER_KEY/);
  });
});

describe('log', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function capture(run: () => void): string {
    let out = '';
    const take = (chunk: unknown) => {
      out += `${String(chunk).replace(/\n$/, '')}\n`;
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(take);
    vi.spyOn(process.stderr, 'write').mockImplementation(take);
    for (const method of ['log', 'info', 'error'] as const) vi.spyOn(console, method).mockImplementation(take);
    run();
    vi.restoreAllMocks();
    return out.trim();
  }

  it.each(['info', 'error'] as const)('%s writes JSON and redacts sensitive keys at any depth', (level) => {
    const out = capture(() =>
      log[level]('hello', {
        clientSecret: 'leak-1',
        refresh_token: 'leak-2',
        apiKey: 'leak-3',
        PASSWORD: 'leak-4',
        headers: { Authorization: 'leak-5' },
        items: [{ credentials: { value: 'leak-6' } }],
        orgId: 'visible',
      }),
    );
    expect(() => JSON.parse(out)).not.toThrow();
    expect(out).toContain('hello');
    expect(out).toContain('visible');
    expect(out).not.toMatch(/leak-/);
  });
});
