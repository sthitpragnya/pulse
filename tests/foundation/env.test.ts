import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../src/lib/env.ts';
import { log } from '../../src/lib/log.ts';

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://pulse_app:pulse_app@127.0.0.1:5440/pulse',
  PULSE_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
};

const https = { PULSE_BASE_URL: 'https://pulse.example.com' }; // production needs it (R28)

describe('loadEnv', () => {
  it('accepts a minimal valid environment', () => {
    expect(() => loadEnv(base)).not.toThrow();
  });

  it('allows PULSE_DEV_LOGIN=1 outside production', () => {
    expect(() => loadEnv({ ...base, PULSE_DEV_LOGIN: '1' })).not.toThrow();
  });

  it('refuses PULSE_DEV_LOGIN=1 in production', () => {
    expect(() => loadEnv({ ...base, ...https, NODE_ENV: 'production', PULSE_DEV_LOGIN: '1' })).toThrow(/PULSE_DEV_LOGIN/);
  });

  it.each([undefined, '', 'prod', 'Development'])('treats NODE_ENV=%j as production', (NODE_ENV) => {
    const env = { ...base, ...https, NODE_ENV };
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

const prod = { ...base, ...https, NODE_ENV: 'production' };

describe('base URL (R28)', () => {
  it('defaults to the Vite port, where the pages are, in development and test (R41)', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(loadEnv({ ...base, NODE_ENV }).baseUrl).toBe('http://localhost:5180');
    }
    expect(loadEnv({ ...base, PULSE_BASE_URL: 'http://localhost:4000' }).baseUrl).toBe('http://localhost:4000');
  });

  it('is required in production and must be https', () => {
    expect(loadEnv(prod).baseUrl).toBe('https://pulse.example.com');
    for (const PULSE_BASE_URL of [undefined, '', 'http://pulse.example.com', 'pulse.example.com', 'ftp://pulse.example.com']) {
      expect(() => loadEnv({ ...prod, PULSE_BASE_URL })).toThrow(/PULSE_BASE_URL/);
    }
  });

  it('has no trailing slash, so links can be built from it', () => {
    expect(loadEnv({ ...prod, PULSE_BASE_URL: 'https://pulse.example.com/' }).baseUrl).toBe('https://pulse.example.com');
  });
});

describe('signup allowlist (R28)', () => {
  it('is a list of lowercase emails, empty when unset', () => {
    expect(loadEnv(base).signupAllowlist).toEqual([]);
    expect(loadEnv({ ...base, PULSE_SIGNUP_ALLOWLIST: '' }).signupAllowlist).toEqual([]);
    expect(loadEnv({ ...base, PULSE_SIGNUP_ALLOWLIST: ' Priya@A.test, ,b@b.test,' }).signupAllowlist).toEqual([
      'priya@a.test',
      'b@b.test',
    ]);
  });
});

const GROUPS = [
  {
    group: 'google' as const,
    vars: { PULSE_GOOGLE_CLIENT_ID: 'gid', PULSE_GOOGLE_CLIENT_SECRET: 'gsecret' },
    value: { clientId: 'gid', clientSecret: 'gsecret' },
  },
  {
    group: 'slack' as const,
    vars: { PULSE_SLACK_CLIENT_ID: 'sid', PULSE_SLACK_CLIENT_SECRET: 'ssecret', PULSE_SLACK_SIGNING_SECRET: 'sign' },
    value: { clientId: 'sid', clientSecret: 'ssecret', signingSecret: 'sign' },
  },
  {
    group: 'ai' as const,
    vars: {
      PULSE_AI_PROVIDER: 'azure',
      PULSE_AI_ENDPOINT: 'https://ai.example.com',
      PULSE_AI_KEY: 'aikey',
      PULSE_AI_MODEL: 'model-1',
      PULSE_AI_INPUT_USD_PER_MTOK: '2.5',
      PULSE_AI_OUTPUT_USD_PER_MTOK: '10',
    },
    value: {
      provider: 'azure',
      endpoint: 'https://ai.example.com',
      key: 'aikey',
      model: 'model-1',
      inputUsdPerMtok: 2.5,
      outputUsdPerMtok: 10,
    },
  },
];

describe.each(GROUPS)('$group settings (R28)', ({ group, vars, value }) => {
  const names = Object.keys(vars);
  const empty = Object.fromEntries(names.map((n) => [n, '']));

  it('are null when wholly unset or empty', () => {
    expect(loadEnv(base)[group]).toBeNull();
    expect(loadEnv({ ...base, ...empty })[group]).toBeNull();
    expect(loadEnv(prod)[group]).toBeNull();
  });

  it('are read when complete', () => {
    expect(loadEnv({ ...base, ...vars })[group]).toEqual(value);
  });

  it.each(names)('name %s when it alone is missing', (missing) => {
    for (const gone of [undefined, '']) {
      expect(() => loadEnv({ ...base, ...vars, [missing]: gone })).toThrow(new RegExp(`${missing}\\b`));
    }
  });

  it('are refused when only one is set', () => {
    const [first] = names;
    expect(() => loadEnv({ ...base, [first!]: 'x' })).toThrow(/PULSE_/);
  });
});

describe('AI prices', () => {
  it.each(['PULSE_AI_INPUT_USD_PER_MTOK', 'PULSE_AI_OUTPUT_USD_PER_MTOK'])('%s must be a number', (name) => {
    for (const bad of ['free', '-1']) {
      expect(() => loadEnv({ ...base, ...GROUPS[2]!.vars, [name]: bad })).toThrow(new RegExp(name));
    }
  });
});

describe('.env.example', () => {
  it('starts as copied, once the master key is filled in', () => {
    const copied = parseEnv(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8'));
    expect(copied.PULSE_MASTER_KEY).toBe(''); // a template holds no secret
    const env = loadEnv({ ...copied, PULSE_MASTER_KEY: base.PULSE_MASTER_KEY });
    expect(env).toMatchObject({ google: null, slack: null, ai: null, signupAllowlist: [] });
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

it('trusts proxies only when told how many (R60)', () => {
  const hops = (value?: string) => loadEnv({ ...base, PULSE_PROXY_HOPS: value }).proxyHops;
  expect(hops()).toBe(0);
  expect(hops('1')).toBe(1);
  for (const bad of ['', '-1', '1.5', '9', 'yes']) expect(() => hops(bad)).toThrow('PULSE_PROXY_HOPS');
});
