import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { api } from '../../src/contracts/api.ts';
import {
  ga4Config,
  ga4Credentials,
  genericConfig,
  genericCredentials,
  metricConfig,
  templateConfig,
} from '../../src/contracts/configs.ts';

const KEY = 'sk_live_must_not_appear';
const good = {
  method: 'POST' as const,
  url: 'https://api.example.com/v1/count?from={{from}}&to={{to}}',
  headers: [{ name: 'Accept', value: 'application/json' }],
  body: '{"since":"{{from}}"}',
  valuePath: 'data[*].count',
  timestampPath: 'data[*].at',
  combine: 'sum' as const,
};
const ok = (change: object) => genericConfig.safeParse({ ...good, ...change }).success;

describe('generic config', () => {
  it('accepts a whole config and one without the optional parts', () => {
    expect(genericConfig.parse(good)).toEqual(good);
    const { body: _b, timestampPath: _t, ...least } = good;
    expect(genericConfig.safeParse(least).success).toBe(true);
    for (const combine of ['sum', 'average', 'last', 'count']) expect(ok({ combine })).toBe(true);
    expect(ok({ url: 'http://example.com/{{from}}' })).toBe(true);
    for (const valuePath of ['a.b', 'a[0]', 'a[*].b', '[0].n']) expect(ok({ valuePath })).toBe(true);
    for (const valuePath of ['', 'a..b', 'a[x]', '.a']) expect(ok({ valuePath })).toBe(false);
  });

  it.each([
    'Authorization',
    'Cookie',
    'X-Api-Key',
    'x-auth-user',
    'PRIVATE-TOKEN',
    'Client-Secret',
    'X-Password',
  ])('refuses a pasted value in the %s header and accepts a reference', (name) => {
    expect(ok({ headers: [{ name, value: KEY }] })).toBe(false);
    expect(ok({ headers: [{ name, value: '{{secret:api}}' }] })).toBe(true);
    expect(ok({ headers: [{ name, value: 'Bearer {{secret:api}}' }] })).toBe(true);
  });

  it.each(['api_key', 'apiKey', 'access_token', 'client_secret', 'password', 'auth', 'api%5Fkey'])(
    'refuses a pasted %s in the URL and accepts a reference',
    (name) => {
      expect(ok({ url: `https://example.com/x?${name}=${KEY}` })).toBe(false);
      expect(ok({ url: `https://example.com/x?a=1&${name}={{secret:api}}` })).toBe(true);
      expect(ok({ url: `https://example.com/x?${name}={{secret:api}}&${name}=${KEY}` })).toBe(false);
    },
  );

  it.each([
    `https://user:${KEY}@example.com/`,
    `https://${KEY}@example.com/`,
    `https://example.com/#access_token=${KEY}`,
    'ftp://example.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https:example.com',
    'not a url',
  ])('refuses the URL %s', (url) => expect(ok({ url })).toBe(false));

  it.each([
    { api_key: KEY },
    { query: { auth: { user: KEY } } },
    { items: [{ token: KEY }] },
    { password: 12345678 },
    { secrets: [KEY] },
  ])('refuses a pasted key in the body %j', (body) => {
    expect(ok({ body: JSON.stringify(body) })).toBe(false);
  });

  it('accepts a reference in the body', () => {
    expect(ok({ body: '{"client_secret":"{{secret:api}}","nested":[{"token":"{{secret:t}}"}],"keyed":false}' })).toBe(true);
  });

  it('does not keep the first value of a repeated body key', () => {
    const parsed = genericConfig.parse({ ...good, body: `{"token":"${KEY}","token":"{{secret:api}}"}` });
    expect(parsed.body).toBe('{"token":"{{secret:api}}"}');
  });

  it('refuses a body that is not JSON, unknown fields and header line breaks', () => {
    expect(ok({ body: `api_key=${KEY}` })).toBe(false);
    expect(ok({ apiKey: KEY })).toBe(false);
    expect(ok({ headers: [{ name: 'Accept', value: 'a\r\nX-Api-Key: 1' }] })).toBe(false);
  });

  it('never puts the refused value in the error', () => {
    const result = genericConfig.safeParse({ ...good, headers: [{ name: 'Authorization', value: KEY }] });
    expect(JSON.stringify(result.error!.issues)).not.toContain(KEY);
  });

  it('takes named secrets as credentials', () => {
    expect(genericCredentials.safeParse({ api: KEY, other_one: 'x' }).success).toBe(true);
    expect(genericCredentials.safeParse({ 'a}}b': KEY }).success).toBe(false);
    expect(genericCredentials.safeParse({ api: '' }).success).toBe(false);
  });
});

describe('ga4', () => {
  const serviceAccountJson = JSON.stringify({ client_email: 'a@p.test', private_key: 'k', project_id: 'p' });

  it('takes a service-account JSON and a property id', () => {
    expect(ga4Credentials.safeParse({ serviceAccountJson, propertyId: '123456' }).success).toBe(true);
    for (const bad of ['{}', 'null', 'nope']) {
      expect(ga4Credentials.safeParse({ serviceAccountJson: bad, propertyId: '1' }).success).toBe(false);
    }
    expect(ga4Credentials.safeParse({ serviceAccountJson, propertyId: 'properties/1' }).success).toBe(false);
  });

  it('covers DAU, an event count and an event ratio, and nothing else', () => {
    for (const config of [
      { measure: 'dau' },
      { measure: 'eventCount', eventName: 'sign_up' },
      { measure: 'eventRatio', numeratorEvent: 'click', denominatorEvent: 'page_view' },
    ]) {
      expect(ga4Config.safeParse(config).success).toBe(true);
      expect(metricConfig.safeParse(config).success).toBe(true);
      expect(ga4Config.safeParse({ ...config, private_key: KEY }).success).toBe(false);
    }
    expect(ga4Config.safeParse({ measure: 'eventCount' }).success).toBe(false);
  });

  it('lets a template leave the event names open', () => {
    expect(templateConfig.safeParse({ measure: 'eventRatio' }).success).toBe(true);
    expect(templateConfig.safeParse({ measure: 'dau', apiKey: KEY }).success).toBe(false);
    expect(templateConfig.safeParse({ headers: [{ name: 'Authorization', value: KEY }] }).success).toBe(false);
  });
});

describe('admin metric routes', () => {
  const metric = {
    id: randomUUID(),
    slug: 's',
    name: 'S',
    unit: 'count',
    grain: 'day',
    rollup: 'sum',
    timeZone: 'UTC',
    description: '',
    settleMinutes: 0,
    synonyms: [],
    sourceUrl: null,
    archivedAt: null,
    labels: [],
    rules: [],
    connectionId: randomUUID(),
    cadenceSeconds: 300,
    lastSuccessAt: null,
    lastError: null,
    pausedReason: null,
    config: good,
  };
  const pasted = [
    { ...good, headers: [{ name: 'Authorization', value: KEY }] },
    { ...good, url: `https://example.com/?api_key=${KEY}` },
    { ...good, body: JSON.stringify({ token: KEY }) },
    { ...good, apiKey: KEY },
  ];
  const request = {
    name: 'S',
    unit: 'count',
    grain: 'day',
    rollup: 'sum',
    connectionId: randomUUID(),
    cadenceSeconds: 300,
  };

  it('return the config, and cannot return one with a pasted key', () => {
    const { response } = api['GET /api/admin/metrics'];
    expect(response.parse({ metrics: [metric] })).toEqual({ metrics: [metric] });
    for (const config of pasted) expect(response.safeParse({ metrics: [{ ...metric, config }] }).success).toBe(false);
  });

  it('refuse a pasted key on the way in', () => {
    const rules = [{ kind: 'stale', staleMinutes: 60 }];
    const create = api['POST /api/admin/metrics'].request;
    expect(create.safeParse({ ...request, config: good, ownerIds: [randomUUID()], rules }).success).toBe(true);
    const preview = api['POST /api/admin/preview'].request;
    for (const config of pasted) {
      expect(create.safeParse({ ...request, config }).success).toBe(false);
      expect(api['PATCH /api/admin/metrics/:id'].request.safeParse({ config }).success).toBe(false);
      expect(preview.safeParse({ connectionId: randomUUID(), config, grain: 'day', rollup: 'sum' }).success).toBe(false);
    }
  });
});
