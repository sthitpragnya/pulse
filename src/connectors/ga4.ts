// Google Analytics 4 through the Data API. All HTTP goes through ctx.fetch, the sign-in too, so nothing here ever
// puts a reply, the key or a token into an error: every reason is our own words.
import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { ga4Config, ga4Credentials, type Ga4Config, type Ga4Credentials } from '../contracts/configs.ts';
import { SourceError, type Connector, type ConnectorCtx, type Point } from '../contracts/connector.ts';
import { canonicalTimeZone, instant } from '../metrics/periods.ts';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const DATA_URL = 'https://analyticsdata.googleapis.com/v1beta/properties/';
const DAY = 86_400_000;
const PAGE = 10_000;
const MAX_KEY_BITS = 4096; // signing blocks the process, ever longer with the key

const tokenReply = z.object({ access_token: z.string().regex(/^[\x21-\x7e]+$/), expires_in: z.number().positive() });
const values = z.array(z.object({ value: z.string() })).default([]);
const reportReply = z.object({
  rows: z.array(z.object({ dimensionValues: values, metricValues: values })).default([]),
  rowCount: z.number().default(0),
  metadata: z
    .object({
      timeZone: z.string().optional(),
      // Each of these three means that rows may be missing from the report (R72).
      subjectToThresholding: z.boolean().optional(),
      dataLossFromOtherRow: z.boolean().optional(),
      samplingMetadatas: z.array(z.unknown()).optional(),
    })
    .default({}),
});

const unreadable = () => new SourceError('Google sent an answer that could not be read');

class Refused extends SourceError {
  readonly status: number;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
  }
}

/** Whether Google's structured details say the API is not switched on. Only compared, never quoted. */
function apiDisabled(text: string): boolean {
  try {
    return (JSON.parse(text) as { error: { details: { reason?: unknown }[] } }).error.details.some(
      (d) => d.reason === 'SERVICE_DISABLED',
    );
  } catch {
    return false;
  }
}

function refusal(url: string, status: number, text: string): Refused {
  const reasons: Record<number, string> = {
    400: 'Google did not accept the request: check the service account key and the property id',
    401: 'Google did not accept the sign-in: check the service account key',
    403:
      url === TOKEN_URL
        ? 'Google refused to sign in this service account: check the key'
        : apiDisabled(text)
          ? 'Enable the Google Analytics Data API in the Google Cloud project of the service account key'
          : 'No permission: give the service account viewer access to this property, and check the property id',
    404: 'Google Analytics has no such property: check the property id',
    429: 'The Google Analytics quota is used up for now',
  };
  return new Refused(status, reasons[status] ?? `Google Analytics answered with status ${status}`);
}

async function call<T>(ctx: ConnectorCtx, schema: z.ZodType<T>, url: string, headers: Record<string, string>, body: string) {
  let res;
  try {
    res = await ctx.fetch(url, { method: 'POST', headers, body });
  } catch (error) {
    // Another error's text can quote the request, key or token and all.
    if (error instanceof SourceError) throw error;
    throw new Error('the request to Google failed');
  }
  if (res.status !== 200) throw refusal(url, res.status, res.text);
  let json: unknown;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw unreadable();
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw unreadable();
  return parsed.data;
}

function readKey(creds: Ga4Credentials): { email: string; pem: string; key: KeyObject } {
  const file = JSON.parse(creds.serviceAccountJson) as { client_email: string; private_key: string; token_uri?: unknown };
  // The address comes from the pasted file, and a signed request must only ever go to Google.
  if (file.token_uri !== undefined && file.token_uri !== TOKEN_URL)
    throw new SourceError('The key file names a sign-in address that is not Google’s');
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(file.private_key);
  } catch {
    // said below: the parser's message is not ours
  }
  if (key?.asymmetricKeyType !== 'rsa') throw new SourceError('The private key in the key file cannot be read');
  if (key.asymmetricKeyDetails!.modulusLength! > MAX_KEY_BITS)
    throw new SourceError(`The private key in the key file is too large: use one of at most ${MAX_KEY_BITS} bits`);
  return { email: file.client_email, pem: file.private_key, key };
}

// Held for the process: a new ctx is built for every call. An entry goes when its request fails.
const tokens = new Map<string, { token: Promise<string>; until: number }>();

async function accessToken(
  ctx: ConnectorCtx,
  creds: Ga4Credentials,
  fresh = false,
): Promise<{ token: string; forget: () => void }> {
  const { email, pem, key } = readKey(creds);
  const id = createHash('sha256').update(JSON.stringify([pem, email, creds.propertyId])).digest('hex');
  const now = ctx.now().getTime();
  let entry = fresh ? undefined : tokens.get(id);
  if (!entry || now >= entry.until) {
    const made = { token: Promise.resolve(''), until: Infinity }; // Infinity while the request runs
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const iat = Math.floor(now / 1000);
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iss: email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 })}`;
    const assertion = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`;
    const form = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion });
    made.token = call(ctx, tokenReply, TOKEN_URL, { 'content-type': 'application/x-www-form-urlencoded' }, `${form}`).then(
      (reply) => {
        made.until = now + (reply.expires_in - 60) * 1000; // renewed a minute early
        return reply.access_token;
      },
      (error) => {
        tokens.delete(id);
        throw error;
      },
    );
    for (const [other, old] of tokens) if (now >= old.until) tokens.delete(other);
    tokens.set(id, (entry = made));
  }
  return { token: await entry.token, forget: () => tokens.delete(id) };
}

type Report = {
  start: string;
  dimensions: string[];
  metric: 'activeUsers' | 'eventCount';
  events?: string[];
  /** The metric's zone: a report in another one is refused (R92). */
  zone?: string;
};

/** All pages of a report that ends today, each row as its dimension values and its one number. */
async function report(ctx: ConnectorCtx, creds: Ga4Credentials, q: Report) {
  const rows: { at: string[]; value: number }[] = [];
  const meta = { timeZone: undefined as string | undefined, rowsHidden: false };
  for (;;) {
    const { token, forget } = await accessToken(ctx, creds);
    const body = {
      dateRanges: [{ startDate: q.start, endDate: 'today' }],
      dimensions: q.dimensions.map((name) => ({ name })),
      metrics: [{ name: q.metric }],
      ...(q.events && {
        dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: q.events, caseSensitive: true } } },
      }),
      limit: PAGE,
      offset: rows.length,
    };
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const url = `${DATA_URL}${creds.propertyId}:runReport`;
    const page = await call(ctx, reportReply, url, headers, JSON.stringify(body)).catch((error) => {
      if (error instanceof Refused && error.status === 401) forget();
      throw error;
    });
    const { timeZone, subjectToThresholding, dataLossFromOtherRow, samplingMetadatas } = page.metadata;
    meta.timeZone ??= timeZone;
    meta.rowsHidden ||= !!(subjectToThresholding || dataLossFromOtherRow || samplingMetadatas?.length);
    if (q.zone && meta.timeZone !== undefined && zoneOf(meta.timeZone) !== q.zone)
      throw new SourceError(
        `The property's time zone is now ${zoneOf(meta.timeZone)}, not ${q.zone}: the metric's time zone must be changed`,
      );
    for (const row of page.rows) {
      const number = row.metricValues[0]?.value;
      if (number === undefined || !/^\d+(\.\d+)?$/.test(number)) throw unreadable();
      rows.push({ at: row.dimensionValues.map((v) => v.value), value: Number(number) });
    }
    if (!page.rows.length || rows.length >= page.rowCount) return { rows, ...meta };
  }
}

function zoneOf(name: string | undefined): string {
  const zone = name === undefined ? null : canonicalTimeZone(name);
  if (!zone) throw unreadable();
  return zone;
}

const propertyZone = async (ctx: ConnectorCtx, creds: Ga4Credentials) =>
  zoneOf((await report(ctx, creds, { start: 'yesterday', dimensions: [], metric: 'activeUsers' })).timeZone);

/** The first instant of a report's `YYYYMMDD` day in the property's zone. */
function dayStart(date: string, zone: string): Date {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(date);
  if (!match) throw unreadable();
  return new Date(instant(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])), zone));
}

/** Zero is a real value (R72): on a day with any event at all, an event without a row happened 0 times. */
async function eventPoints(
  ctx: ConnectorCtx,
  creds: Ga4Credentials,
  config: Exclude<Ga4Config, { measure: 'dau' }>,
  { start, zone }: Pick<Report, 'start' | 'zone'>,
): Promise<Point[]> {
  const [top, bottom] =
    config.measure === 'eventCount' ? [config.eventName] : [config.numeratorEvent, config.denominatorEvent];
  const events = [...new Set([top!, ...(bottom ? [bottom] : [])])];
  const all = await report(ctx, creds, { start, zone, dimensions: ['date'], metric: 'eventCount' });
  const named = await report(ctx, creds, { start, zone, dimensions: ['date', 'eventName'], metric: 'eventCount', events });

  // A name nobody has seen is a mistake to report, never a 0.
  const absent = events.filter((name) => !named.rows.some((r) => r.at[1] === name));
  if (absent.length) {
    const seen = await report(ctx, creds, {
      start: '365daysAgo',
      zone,
      dimensions: ['eventName'],
      metric: 'eventCount',
      events: absent,
    });
    const unknown = absent.find((name) => !seen.rows.some((r) => r.at[0] === name));
    if (unknown !== undefined) {
      // A report that leaves rows out proves nothing about the name, so there is neither an error nor a 0.
      if (seen.rowsHidden) return [];
      throw new SourceError(
        `Google Analytics has not seen the event "${unknown}" in the last 365 days; a new event can take 48 hours to appear`,
      );
    }
  }

  const counts = new Map(named.rows.map((r) => [`${r.at[0]} ${r.at[1]}`, r.value]));
  const days = new Set([...all.rows, ...named.rows].map((r) => r.at[0]!));
  return [...days].flatMap((date) => {
    // Where rows may be hidden, a missing one says nothing.
    const hidden = all.rowsHidden || named.rowsHidden;
    const count = (name: string) => counts.get(`${date} ${name}`) ?? (hidden ? undefined : 0);
    const n = count(top!);
    const d = bottom ? count(bottom) : 1;
    if (n === undefined || !d) return [];
    return [{ ts: dayStart(date, zoneOf(named.timeZone ?? all.timeZone)), value: n / d }];
  });
}

const template = { grain: 'day' as const, cadenceSeconds: 3600, settleMinutes: 480 };

export const ga4: Connector<Ga4Credentials, Ga4Config> = {
  kind: 'ga4',
  displayName: 'Google Analytics 4',
  credentialFields: [
    { key: 'serviceAccountJson', label: 'Service account key (JSON)', secret: true, multiline: true },
    { key: 'propertyId', label: 'Property id', secret: false },
  ],
  credentialsSchema: ga4Credentials,
  configSchema: ga4Config,
  grains: ['day'],
  metricTemplates: [
    { ...template, id: 'dau', name: 'Daily active users', description: 'Users active on the day', unit: 'count', rollup: 'avg', config: { measure: 'dau' } },
    { ...template, id: 'signups', name: 'Sign-ups', description: 'How often the sign_up event happened', unit: 'count', rollup: 'sum', config: { measure: 'eventCount', eventName: 'sign_up' } },
    { ...template, id: 'click-through', name: 'Click-through rate', description: 'One event divided by another', unit: 'percent', rollup: 'avg', config: { measure: 'eventRatio' } },
  ],
  async test(ctx, creds) {
    try {
      await accessToken(ctx, creds, true); // a cached token would pass for a key that was deleted
      await propertyZone(ctx, creds);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof SourceError ? error.reason : 'Could not reach Google Analytics' };
    }
  },
  timeZone: propertyZone,
  async fetch(ctx, creds, config, window) {
    // Always the last 3 days, which Google still revises. Days are whole in a report, so starting a little early, to
    // cover any zone, costs nothing.
    const first = Math.min(window.from.getTime() - DAY, ctx.now().getTime() - 4 * DAY);
    const start = new Date(first).toISOString().slice(0, 10);
    const zone = window.timeZone;
    if (config.measure !== 'dau') return eventPoints(ctx, creds, config, { start, zone });
    const { rows, timeZone } = await report(ctx, creds, { start, zone, dimensions: ['date'], metric: 'activeUsers' });
    return rows.map((r) => ({ ts: dayStart(r.at[0] ?? '', zoneOf(timeZone)), value: r.value }));
  },
};
