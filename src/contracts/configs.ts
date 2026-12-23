// Credentials and metric config of the PoC connectors (R24). Connectors and Web both import these, so no server code.
// A config is stored and shown to admins, so it must never hold a secret itself, only {{secret:name}}.
import { z } from 'zod';

const obj = z.strictObject;

const SECRET_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SECRET_REF = /\{\{secret:[A-Za-z0-9_-]{1,64}\}\}/;
// A header, query parameter or JSON key called this must take its value from a secret.
// `auth`, but not the word author: authorization and authorize carry on with an i.
const SENSITIVE = /auth(?!or(?!i))|cookie|key|token|secret|credential|passw|pwd/i;
/** Too common inside other words, so only as the whole name. */
const SENSITIVE_NAME = /^(x[-_])?(sig|signature|code)$/i;
const sensitive = (name: string) => SENSITIVE.test(name) || SENSITIVE_NAME.test(name);

/** One secret reference after an optional known scheme (R36): nothing pasted beside it. */
const ONE_REFERENCE = /^((bearer|basic|token|apikey|geniekey)\s+|token\s+token=)?\{\{secret:[A-Za-z0-9_-]{1,64}\}\}$/i;
const onlyReference = (value: string) => ONE_REFERENCE.test(value.trim());

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const ga4Credentials = obj({
  serviceAccountJson: z.string().max(20_000).refine((text) => {
    const key = parse(text) as { client_email?: unknown; private_key?: unknown } | null | undefined;
    return typeof key?.client_email === 'string' && typeof key.private_key === 'string';
  }, 'Paste the whole service-account JSON key file'),
  propertyId: z.string().regex(/^\d{1,20}$/, 'The numeric GA4 property id'),
});

// Google takes letters of any language, with their marks; never quotes, spaces or control characters.
const eventName = z.string().regex(/^\p{L}[\p{L}\p{M}\p{N}_]{0,39}$/u);
const dau = obj({ measure: z.literal('dau') });
const eventCount = obj({ measure: z.literal('eventCount'), eventName });
const eventRatio = obj({ measure: z.literal('eventRatio'), numeratorEvent: eventName, denominatorEvent: eventName });
export const ga4Config = z.discriminatedUnion('measure', [dau, eventCount, eventRatio]);

/** Named secrets, referred to from the config as {{secret:name}}. */
// Limited because every reply and error is searched for every secret (R85).
export const genericCredentials = z
  .record(z.string().regex(SECRET_NAME), z.string().min(1).max(20_000))
  .refine((secrets) => {
    const values = Object.values(secrets);
    return values.length <= 10 && new TextEncoder().encode(values.join('')).length <= 32 * 1024;
  }, 'A connection holds at most 10 secrets, together at most 32 KB');

// shortcut: secrets are recognised by the name they are filed under, so one pasted into a URL path or under an
// innocent name gets through. Scan values too if that happens.
const url = z.string().max(4000).refine((text) => {
  if (text.includes('\0') || !/^https?:\/\//i.test(text) || text.includes('#') || !URL.canParse(text)) return false;
  const u = new URL(text);
  return !u.username && !u.password && [...u.searchParams].every(([k, v]) => !sensitive(k) || onlyReference(v));
}, 'An http or https address without a user, password or #; secrets as {{secret:name}}');

const header = obj({
  name: z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/),
  value: z.string().max(4000).regex(/^[^\r\n\0]*$/),
}).refine((h) => !(sensitive(h.name) || /^\s*(bearer|basic)\s/i.test(h.value)) || onlyReference(h.value), {
  message: 'Save the key as a secret and write {{secret:name}} here',
  path: ['value'],
});

const MAX_DEPTH = 64;

/** False for a pasted secret, a number that would not survive re-serialising, or absurd nesting. */
function storable(value: unknown, secret: boolean, depth: number): boolean {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return false;
    return !secret;
  }
  if (typeof value === 'string') return !secret || onlyReference(value);
  if (value === null || typeof value !== 'object') return true;
  if (depth >= MAX_DEPTH) return false;
  return Object.entries(value).every(([k, v]) =>
    storable(v, secret || (!Array.isArray(value) && sensitive(k)), depth + 1),
  );
}

const storableJson = (text: string) => {
  const json = parse(text);
  return json !== undefined && storable(json, false, 0) ? json : undefined;
};

// Rewritten from the parsed form: a repeated key would otherwise keep its first value in the stored text.
const body = z
  .string()
  .max(20_000)
  .overwrite((text) => {
    const json = storableJson(text);
    return json === undefined ? text : JSON.stringify(json);
  })
  .refine((text) => storableJson(text) !== undefined, 'Must be JSON, with secrets as {{secret:name}}');

/** A path into the response: a.b, a[0], a[*].b */
const path = z.string().max(500).regex(/^([^.[\]\0]+|\[(\d+|\*)\])(\.[^.[\]\0]+|\[(\d+|\*)\])*$/);

export const genericConfig = obj({
  method: z.enum(['GET', 'POST']),
  url, // may hold {{from}} and {{to}}
  headers: z.array(header).max(30),
  body: body.optional(),
  valuePath: path,
  timestampPath: path.optional(),
  combine: z.enum(['sum', 'average', 'last', 'count']),
});

export const metricConfig = z.union([ga4Config, genericConfig]);

/** What a metric template may prefill. */
export const templateConfig = z.union([
  dau,
  eventCount.partial({ eventName: true }),
  eventRatio.partial({ numeratorEvent: true, denominatorEvent: true }),
  genericConfig.partial(),
]);

export type Ga4Credentials = z.infer<typeof ga4Credentials>;
export type Ga4Config = z.infer<typeof ga4Config>;
export type GenericCredentials = z.infer<typeof genericCredentials>;
export type GenericConfig = z.infer<typeof genericConfig>;
export type MetricConfig = z.infer<typeof metricConfig>;
