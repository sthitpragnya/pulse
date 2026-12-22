import { describe, expect, it } from 'vitest';
import { readPath } from '../../src/connectors/jsonPath.ts';
import { connectors } from '../../src/connectors/registry.ts';
import { genericConfig, type GenericConfig } from '../../src/contracts/configs.ts';
import { SourceError, type ConnectorCtx, type SafeFetch } from '../../src/contracts/connector.ts';

const TOKEN = 'invented/token+91ac=';
const BODY = 'body-marker-5d2e';
const window = { from: new Date('2026-12-01T00:00:00.000Z'), to: new Date('2026-12-02T10:15:42.500Z') };

type Sent = { url: string; init: Parameters<SafeFetch>[1] };

/** A context whose fetch answers with `response` (a string is sent as it is). */
function context(response: unknown, status = 200, fail?: (sent: Sent) => Error) {
  const sent: Sent[] = [];
  const ctx: ConnectorCtx = {
    now: () => window.to,
    fetch: async (url, init) => {
      sent.push({ url, init });
      if (fail) throw fail({ url, init });
      const text = typeof response === 'string' ? response : JSON.stringify(response);
      return { status, headers: new Headers(), text, ms: 1 };
    },
  };
  return { ctx, sent };
}

const config = (over: Partial<GenericConfig> = {}): GenericConfig =>
  genericConfig.parse({
    method: 'GET',
    url: 'https://tool.test/stats',
    headers: [],
    valuePath: 'data.total',
    combine: 'sum',
    ...over,
  });

const generic = () => connectors.get('generic')!;
const run = (ctx: ConnectorCtx, over?: Partial<GenericConfig>, creds: Record<string, string> = { token: TOKEN }) =>
  generic().fetch(ctx, creds, config(over), window);
const failure = async (promise: Promise<unknown>): Promise<Error> => {
  const error = await promise.then(
    () => null,
    (e) => e as Error,
  );
  if (!error) throw new Error('expected a failure');
  return error;
};

/** R57: only a SourceError's reason is stored for owners; anything else becomes `Fetch failed`. */
const sourceFailure = async (promise: Promise<unknown>): Promise<string> => {
  const error = await failure(promise);
  expect(error).toBeInstanceOf(SourceError);
  return (error as SourceError).reason;
};

describe('readPath', () => {
  const json = { a: { b: 1 }, list: [{ b: 2 }, { b: 3 }] };

  it.each([
    ['a.b', [1]],
    ['list[0].b', [2]],
    ['list[1].b', [3]],
    ['list[*].b', [2, 3]],
  ])('reads %s', (path, expected) => {
    expect(readPath(json, path)).toEqual(expected);
  });

  it('reads from an array at the top', () => {
    expect(readPath([{ v: 4 }, { v: 5 }], '[*].v')).toEqual([4, 5]);
  });

  it.each(['a.z', 'z.b', 'list[9].b', 'a[*].b', 'a.b.c', 'constructor.name', '__proto__.constructor'])(
    'finds nothing at %s',
    (path) => {
      expect(readPath(json, path).filter((v) => v !== undefined)).toEqual([]);
    },
  );
});

describe('generic connector', () => {
  it('is registered and accepts named secrets', async () => {
    expect(generic().kind).toBe('generic');
    expect(generic().credentialsSchema.safeParse({ token: TOKEN }).success).toBe(true);
    expect(generic().configSchema.safeParse(config()).success).toBe(true);
    expect(generic().configSchema.safeParse({ measure: 'dau' }).success).toBe(false);
    expect(await generic().test(context({}).ctx, { token: TOKEN })).toEqual({ ok: true });
  });

  it('puts the window into the URL, encoded, and into the body and headers', async () => {
    const { ctx, sent } = context({ data: { total: 1 } });
    await run(ctx, {
      method: 'POST',
      url: 'https://tool.test/stats?since={{from}}&until={{to}}&again={{from}}',
      headers: [{ name: 'X-Since', value: '{{from}}' }],
      body: '{"from":"{{from}}","to":"{{to}}"}',
    });
    const from = encodeURIComponent('2026-12-01T00:00:00.000Z');
    const to = encodeURIComponent('2026-12-02T10:15:42.500Z');
    expect(sent[0]!.url).toBe(`https://tool.test/stats?since=${from}&until=${to}&again=${from}`);
    expect(sent[0]!.init).toMatchObject({ method: 'POST' });
    expect(JSON.parse(sent[0]!.init!.body!)).toEqual({ from: window.from.toISOString(), to: window.to.toISOString() });
  });

  it('fills secrets into headers, the query and the body', async () => {
    const odd = 'a"b\\c&d=e f$&{{from}}';
    const { ctx, sent } = context({ data: { total: 1 } });
    await run(
      ctx,
      {
        method: 'POST',
        url: 'https://tool.test/stats?api_key={{secret:odd}}&v=1',
        headers: [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }],
        body: '{"password":"{{secret:odd}}"}',
      },
      { token: TOKEN, odd },
    );
    expect(sent[0]!.init!.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    const url = new URL(sent[0]!.url);
    expect([url.searchParams.get('api_key'), url.searchParams.get('v')]).toEqual([odd, '1']);
    expect(JSON.parse(sent[0]!.init!.body!)).toEqual({ password: odd });
  });

  it('refuses a reference to a secret that is not saved, before sending anything', async () => {
    for (const name of ['absent', 'constructor']) {
      const { ctx, sent } = context({ data: { total: 1 } });
      const reason = await sourceFailure(run(ctx, { headers: [{ name: 'X-Key', value: `{{secret:${name}}}` }] }));
      expect(reason).toContain(name);
      expect(sent).toEqual([]);
    }
  });

  const rows = { data: [{ count: 2 }, { count: 3 }, { count: 5 }] };

  it.each([
    ['sum', 10],
    ['average', 10 / 3],
    ['last', 5],
    ['count', 3],
  ] as const)('combines by %s', async (combine, expected) => {
    const points = await run(context(rows).ctx, { valuePath: 'data[*].count', combine });
    expect(points).toHaveLength(1);
    expect(points[0]!.value).toBeCloseTo(expected, 6);
  });

  it('stamps a single point at the end of the window, floored to the minute', async () => {
    expect(await run(context({ data: { total: 7 } }).ctx)).toEqual([
      { ts: new Date('2026-12-02T10:15:00.000Z'), value: 7 },
    ]);
  });

  it('gives one point per row when there is a timestamp path', async () => {
    const data = [
      { at: '2026-12-01T01:00:00Z', count: 2 },
      { at: '2026-12-01T02:00:00Z', count: '3' },
    ];
    const points = await run(context({ data }).ctx, { valuePath: 'data[*].count', timestampPath: 'data[*].at' });
    expect(points).toEqual([
      { ts: new Date(data[0]!.at), value: 2 },
      { ts: new Date(data[1]!.at), value: 3 },
    ]);
  });

  it('combines rows that share a time, reading a time without an offset in the zone of the window', async () => {
    const data = [
      { at: '2026-12-01T06:30:00', count: 2 },
      { at: '2026-12-01T01:00:00Z', count: 3 },
    ];
    const zoned = { ...window, timeZone: 'Asia/Kolkata' };
    const rowsConfig = config({ valuePath: 'data[*].count', timestampPath: 'data[*].at' });
    expect(await generic().fetch(context({ data }).ctx, { token: TOKEN }, rowsConfig, zoned)).toEqual([
      { ts: new Date('2026-12-01T01:00:00Z'), value: 5 },
    ]);
  });

  it.each([{ count: 1 }, { at: 'yesterday-ish', count: 1 }, { at: null, count: 1 }])(
    'fails on the row %j instead of guessing its time',
    async (row) => {
      const data = [{ at: '2026-12-01T01:00:00Z', count: 2 }, row];
      const promise = run(context({ data }).ctx, { valuePath: 'data[*].count', timestampPath: 'data[*].at' });
      expect(await sourceFailure(promise)).toContain('data[*].at');
    },
  );

  it('accepts a numeric string', async () => {
    expect((await run(context({ data: { total: '42' } }).ctx))[0]!.value).toBe(42);
  });

  it('accepts a real zero', async () => {
    expect((await run(context({ data: { total: 0 } }).ctx))[0]!.value).toBe(0);
  });

  it.each([
    {},
    { data: {} },
    { data: { total: null } },
    { data: { total: 'abc' } },
    { data: { total: '' } },
    { data: { total: '  ' } },
    { data: { total: true } },
    { data: { total: [] } },
    { data: { total: {} } },
    { data: { total: 'Infinity' } },
    '{"data":{"total":1e999}}',
    'null',
  ])('fails, and stores no 0, for %j', async (response) => {
    expect(await sourceFailure(run(context(response).ctx))).toContain('No number at "data.total"');
  });

  it.each(['sum', 'average', 'last', 'count'] as const)('fails on an empty array (%s)', async (combine) => {
    const promise = run(context({ data: [] }).ctx, { valuePath: 'data[*].count', combine });
    expect(await sourceFailure(promise)).toContain('No number at "data[*].count"');
  });

  it.each([null, 'abc', undefined])('fails when one row of several is %j', async (bad) => {
    const data = [{ count: 2 }, { count: bad }];
    const promise = run(context({ data }).ctx, { valuePath: 'data[*].count' });
    expect(await sourceFailure(promise)).toContain('No number at "data[*].count"');
  });

  it.each([401, 403, 500])('fails on status %i without quoting the body', async (status) => {
    const promise = run(context({ data: { total: 1 }, note: `${BODY} ${TOKEN}` }, status).ctx);
    const error = await failure(promise);
    expect(await sourceFailure(promise)).toContain(String(status));
    expect(error.message).not.toContain(BODY);
    expect(error.message).not.toContain(TOKEN);
  });

  it('fails on a body that is not JSON without quoting it', async () => {
    const promise = run(context(`${BODY} ${TOKEN}`).ctx);
    const error = await failure(promise);
    await sourceFailure(promise);
    expect(error.message).not.toContain(BODY.slice(0, 6));
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toMatch(/Unexpected|position|is not valid JSON/);
    expect(String(error.cause ?? '')).not.toContain(BODY.slice(0, 6));
  });

  it('shows ••• where an error message holds a secret, also in its encoded form', async () => {
    const { ctx } = context({}, 200, ({ url, init }) => new Error(`cannot reach ${url} with ${JSON.stringify(init)} ${TOKEN}`));
    const error = await failure(
      run(ctx, {
        url: 'https://tool.test/stats?api_key={{secret:token}}',
        headers: [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }],
      }),
    );
    const everything = `${error.message}\n${error.stack}\n${String(error.cause ?? '')}`;
    expect(error.message).toContain('•••');
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(encodeURIComponent(TOKEN));
  });
});
