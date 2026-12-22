// R76 and masking: what a tool sends back, or a secret is made of, never stops the server or gets through.
import { describe, expect, it, vi } from 'vitest';
import { mask } from '../../src/connectors/generic.ts';
import { readPath } from '../../src/connectors/jsonPath.ts';
import { connectors } from '../../src/connectors/registry.ts';
import { genericConfig, genericCredentials } from '../../src/contracts/configs.ts';
import { instant } from '../../src/metrics/periods.ts';

vi.mock('../../src/metrics/periods.ts', async (original) => {
  const real = await original<typeof import('../../src/metrics/periods.ts')>();
  return { ...real, instant: vi.fn(real.instant) };
});

const window = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z') };

function run(response: unknown, over: object = {}, creds: Record<string, string> = {}, timeZone?: string) {
  const config = genericConfig.parse({
    method: 'GET', url: 'https://tool.test/', headers: [], valuePath: '[*]', combine: 'sum', ...over,
  });
  const ctx = {
    now: () => window.to,
    fetch: async () => ({ status: 200, headers: new Headers(), text: JSON.stringify(response), ms: 1 }),
  };
  return connectors.get('generic')!.fetch(ctx, creds, config, { ...window, timeZone });
}

/** Generous: the work takes milliseconds, and a quadratic version takes many times the bound. */
async function quickly<T>(work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    expect(performance.now() - started).toBeLessThan(5000);
  }
}

describe('work on a reply', () => {
  it('is linear in rows that share a time', async () => {
    const points = await quickly(() => run(Array(50_000).fill(1)));
    expect(points).toEqual([{ ts: window.to, value: 50_000 }]);
  });

  it('refuses more than 50,000 values, readably', async () => {
    await expect(quickly(() => run(Array(100_000).fill(1)))).rejects.toThrow('more than 50,000 values');
  });

  it('refuses a path of more than 20 steps', async () => {
    const path = `[*]${'.a'.repeat(248)}`;
    await expect(quickly(() => run(Array(1000).fill(0), { valuePath: path }))).rejects.toThrow('more than 20 steps');
    expect(() => readPath({}, 'a.'.repeat(20) + 'a')).toThrow('more than 20 steps');
  });
});

describe('times (R74)', () => {
  const at = async (time: unknown, zone = 'America/New_York') =>
    (await run([{ at: time, n: 1 }], { valuePath: '[*].n', timestampPath: '[*].at' }, {}, zone))[0]!.ts.toISOString();

  it.each([
    ['2026-12-07', 'America/New_York', '2026-12-07T05:00:00.000Z'],
    ['2026-12-07T01:00:00', 'America/New_York', '2026-12-07T06:00:00.000Z'],
    ['2026-12-07 22:00', 'Asia/Kolkata', '2026-12-07T16:30:00.000Z'],
    ['2026-12-07T22:00:00+01:00', 'Asia/Kolkata', '2026-12-07T21:00:00.000Z'],
    ['2026-12-07T22:00:00Z', 'Asia/Kolkata', '2026-12-07T22:00:00.000Z'],
    [1764547200, 'Asia/Kolkata', '2025-12-01T00:00:00.000Z'],
    [1764547200000, 'Asia/Kolkata', '2025-12-01T00:00:00.000Z'],
  ])('reads %s in %s', async (time, zone, expected) => {
    expect(await at(time, zone)).toBe(expected);
  });

  it.each(['2026-02-30', '2026-13-01', '2026-12-07T24:00:00Z', '1764547200', 1764547200.5, -5, 'soon'])(
    'refuses %j, naming the formats',
    async (time) => {
      await expect(at(time)).rejects.toThrow(/ISO.*Unix/);
    },
  );
});

describe('times a tool cannot mean', () => {
  const read = (time: unknown) => run([{ at: time, n: 1 }], { valuePath: '[*].n', timestampPath: '[*].at' });

  it('works a local time out once per distinct text', async () => {
    vi.mocked(instant).mockClear();
    const rows = Array.from({ length: 1000 }, (_, i) => ({ at: i % 2 ? '2026-12-01' : '2026-11-30', n: 1 }));
    await run(rows, { valuePath: '[*].n', timestampPath: '[*].at' }, {}, 'America/New_York');
    expect(instant).toHaveBeenCalledTimes(2);
  });

  it.each([20261201, 946684799, '1999-12-31T23:59:59Z', '2027-12-04', 1900000000])('refuses %j', async (time) => {
    await expect(read(time)).rejects.toThrow(/ISO.*Unix/);
  });

  it.each(['2000-01-01T00:00:00Z', '2027-12-01'])('accepts %j', async (time) => {
    expect(await read(time)).toHaveLength(1);
  });
});

describe('a connection', () => {
  const secrets = (n: number, size: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, 'x'.repeat(size)]));

  it('holds at most 10 secrets, together at most 32 KB (R85)', () => {
    expect(genericCredentials.safeParse(secrets(10, 100)).success).toBe(true);
    expect(genericCredentials.safeParse(secrets(2, 16 * 1024)).success).toBe(true);
    for (const over of [secrets(11, 1), secrets(2, 16 * 1024 + 1), { a: 'é'.repeat(17_000) }]) {
      const result = genericCredentials.safeParse(over);
      expect(result.error?.issues[0]!.message).toContain('at most 10 secrets');
    }
  });
});

describe('values', () => {
  it.each(['0x10', '0b11', '0o7', '1,200'])('refuses %s', async (value) => {
    await expect(run([value])).rejects.toThrow('No number');
  });

  it.each([['12', 12], [' -1.5 ', -1.5], ['.5', 0.5], ['1e3', 1000]])('accepts %j', async (value, expected) => {
    expect((await run([value]))[0]!.value).toBe(expected);
  });
});

describe('mask', () => {
  it('never reads its own replacement again, whatever the secrets are', () => {
    const out = mask('•'.repeat(1000), ['•', '••', '•', '•••', '•']);
    expect(out.length).toBeLessThanOrEqual(4000);
    expect(mask('a•b', ['•', '•'])).toBe('a•••b');
  });

  it.each([
    ['lower-case percent codes', 'x a%2fb%3dc y', 'a/b=c'],
    ['\\u escapes of letters', 'x caf\\u00e9-key y', 'café-key'],
    ['\\u escapes in either case', 'x caf\\u00E9-key y', 'café-key'],
    ['\\u escapes of markup', 'x a\\u003cb\\u003ec y', 'a<b>c'],
  ])('covers %s', (_, text, secret) => {
    expect(mask(text, [secret])).toBe('x ••• y');
  });

  it('covers a secret right after a percent sign', () => {
    expect(mask('100%abCdef123 done', ['abCdef123'])).toBe('100%••• done');
  });

  it('covers overlapping secrets, and one that overlaps itself', () => {
    expect(mask('<abcdefghi>', ['abcdef', 'defghi'])).toBe('<•••>');
    expect(mask('<aaaaa>', ['aa'])).toBe('<•••>');
  });

  it('is quick with a long repetitive secret', async () => {
    const out = await quickly(async () => mask('a'.repeat(1024 * 1024), ['a'.repeat(20_000)]));
    expect(out).toBe('•••');
  });
});

describe('a secret that cannot be a header', () => {
  it.each(['line\nbreak', 'omega-Ω'])('is named as the problem (%j)', async (token) => {
    const headers = [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }];
    await expect(run([1], { headers }, { token })).rejects.toThrow('saved secret cannot be used in a header');
  });
});
