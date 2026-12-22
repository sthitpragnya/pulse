// R76 and masking: what a tool sends back, or a secret is made of, never stops the server or gets through.
import { describe, expect, it } from 'vitest';
import { mask } from '../../src/connectors/generic.ts';
import { readPath } from '../../src/connectors/jsonPath.ts';
import { connectors } from '../../src/connectors/registry.ts';
import { genericConfig } from '../../src/contracts/configs.ts';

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
