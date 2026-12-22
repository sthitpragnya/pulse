// Any HTTP and JSON API (PRD §5.2). Also home of the masking every connector's errors go through.
import { genericConfig, genericCredentials, type GenericConfig, type GenericCredentials } from '../contracts/configs.ts';
import { SourceError, type Connector, type Point } from '../contracts/connector.ts';
import { instant } from '../metrics/periods.ts';
import { readPath } from './jsonPath.ts';

const MASKED_LENGTH = 4000;

/** The spellings in which a tool may echo a secret. */
function spellings(secret: string): string[] {
  const url = encodeURIComponent(secret.toWellFormed());
  const json = JSON.stringify(secret).slice(1, -1);
  const unicode = (chars: RegExp) => json.replace(chars, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return [
    secret,
    url,
    url.replaceAll("'", '%27'), // as a URL parser writes it
    new URLSearchParams({ s: secret }).toString().slice(2), // a form's `+` for a space
    json,
    json.replaceAll('/', '\\/'),
    // Some encoders write other characters, or markup, as \u escapes.
    ...[/[\u007f-\uffff]/g, /[<>&'=]/g, /[<>&'=\u007f-\uffff]/g].map(unicode),
  ];
}

/** Percent and \u codes in one case. The length stays, so positions in the result are positions in the text. */
const oneCase = (s: string) =>
  s.replace(/%[0-9a-f]{2}|\\u[0-9a-f]{4}/gi, (code) =>
    code[0] === '%' ? code.toUpperCase() : `\\u${code.slice(2).toLowerCase()}`,
  );

function markMatches(hay: string, form: string, ends: Int32Array): void {
  const back = new Int32Array(form.length);
  for (let i = 1, k = 0; i < form.length; i++) {
    while (k && form[i] !== form[k]) k = back[k - 1]!;
    if (form[i] === form[k]) k++;
    back[i] = k;
  }
  for (let i = 0, k = 0; i < hay.length; i++) {
    while (k && hay[i] !== form[k]) k = back[k - 1]!;
    if (hay[i] === form[k]) k++;
    if (k === form.length) {
      ends[i + 1 - k] = Math.max(ends[i + 1 - k]!, i + 1);
      k = back[k - 1]!;
    }
  }
}

/**
 * `text` with every secret replaced, also as it reads in a URL or in JSON, and then cut to 4,000 characters. All
 * matches are found in the text as it came (Knuth-Morris-Pratt, linear also for repetitive secrets), so a replacement
 * is never read again, and overlapping ones become one.
 */
export function mask(text: string, secrets: string[]): string {
  const hay = oneCase(text);
  const ends = new Int32Array(hay.length); // ends[i]: where the longest match starting at i stops
  for (const form of new Set(secrets.flatMap(spellings).filter(Boolean).map(oneCase))) markMatches(hay, form, ends);
  // Also in the text as it came: `%` before a secret would otherwise turn its first letters into a percent code.
  for (const secret of new Set(secrets.filter(Boolean))) markMatches(text, secret, ends);
  let out = '';
  let kept = 0; // the text before this is in `out`
  let hidden = 0; // the text before this is masked
  for (let i = 0; i < text.length && out.length < MASKED_LENGTH; i++) {
    if (ends[i]! > hidden) {
      if (i >= hidden) out += text.slice(kept, i) + '•••';
      hidden = kept = ends[i]!;
    } else if (i >= hidden && i - kept >= MASKED_LENGTH) break;
  }
  if (out.length < MASKED_LENGTH) out += text.slice(kept, kept + MASKED_LENGTH);
  return out.slice(0, MASKED_LENGTH);
}

/** A new error of the same kind with nothing of the old one but its masked message: no stack, no cause. */
export function masked(error: unknown, secrets: string[]): Error {
  const text = mask(error instanceof Error ? error.message : 'Fetch failed', secrets);
  return error instanceof SourceError ? new SourceError(text) : new Error(text);
}

const PLACEHOLDER = /\{\{(from|to|secret:([A-Za-z0-9_-]{1,64}))\}\}/g;
// A date, or a date and time, with or without an offset.
const ISO = /^(\d{4}-\d{2}-\d{2})([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;
const DECIMAL = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?\s*$/i;
/** Below this a whole number is Unix seconds, from it on milliseconds: as seconds it would be past the year 5000. */
const MILLISECONDS = 1e11;

function toNumber(value: unknown): number {
  return typeof value === 'number' || (typeof value === 'string' && DECIMAL.test(value)) ? Number(value) : NaN;
}

/** A time without an offset is a reading in the metric's zone (R74). */
function toTime(value: unknown, zone: string): number {
  if (typeof value === 'number')
    return Number.isInteger(value) && value >= 0 ? (value < MILLISECONDS ? value * 1000 : value) : NaN;
  const match = typeof value === 'string' ? ISO.exec(value) : null;
  if (!match) return NaN;
  const [text, date, time, , , offset] = match;
  const reading = (offset ? text.slice(0, -offset.length) : text).toUpperCase();
  const wallTime = Date.parse(time ? `${reading}Z` : reading);
  // Date.parse rolls 30 February and 24:00 over into the next day.
  if (!Number.isFinite(wallTime) || !new Date(wallTime).toISOString().startsWith(date!)) return NaN;
  return offset ? Date.parse(text.toUpperCase()) : instant(wallTime, zone);
}

const COMBINE: Record<GenericConfig['combine'], (values: number[]) => number> = {
  sum: (v) => v.reduce((a, b) => a + b, 0),
  average: (v) => v.reduce((a, b) => a + b, 0) / v.length,
  last: (v) => v.at(-1)!,
  count: (v) => v.length,
};

/** A time before this, or more than a year ahead, is a number that is not a time, such as 20261201. */
const EARLIEST = Date.UTC(2000, 0, 1);
const YEAR = 366 * 86_400_000;

function parsePoints(
  text: string,
  config: GenericConfig,
  { to, timeZone = 'UTC' }: { to: Date; timeZone?: string },
  now: Date,
): Point[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SourceError('The answer is not JSON'); // the parser's message quotes the answer
  }
  const noNumber = () => new SourceError(`No number at "${config.valuePath}"`);
  const values = readPath(json, config.valuePath).map(toNumber);
  if (!values.length || !values.every(Number.isFinite)) throw noNumber();

  const end = Math.floor(to.getTime() / 60_000) * 60_000;
  // Each distinct text is worked out once: reading it in a zone is slow, and rows repeat.
  const seen = new Map<unknown, number>();
  const timeOf = (value: unknown) => {
    let time = seen.get(value);
    if (time === undefined) seen.set(value, (time = toTime(value, timeZone)));
    return time;
  };
  const times = config.timestampPath ? readPath(json, config.timestampPath).map(timeOf) : values.map(() => end);
  const latest = now.getTime() + YEAR;
  if (times.length !== values.length || !times.every((time) => time >= EARLIEST && time <= latest))
    throw new SourceError(
      `No ISO 8601 date or whole Unix time (seconds or milliseconds), from 2000 to a year ahead, for every number at "${config.timestampPath}"`,
    );

  // Rows that share a time are combined: a metric has one point per time.
  const byTime = new Map<number, number[]>();
  times.forEach((time, i) => {
    const group = byTime.get(time);
    if (group) group.push(values[i]!);
    else byTime.set(time, [values[i]!]);
  });
  return [...byTime].map(([time, group]) => {
    const value = COMBINE[config.combine](group);
    if (!Number.isFinite(value)) throw noNumber();
    return { ts: new Date(time), value };
  });
}

export const generic: Connector<GenericCredentials, GenericConfig> = {
  kind: 'generic',
  displayName: 'HTTP / JSON API',
  credentialFields: [], // the admin names them; all are secret
  credentialsSchema: genericCredentials,
  configSchema: genericConfig,
  metricTemplates: [],
  // There is no address to call until a metric has one: the preview is the real test.
  test: async () => ({ ok: true }),
  async fetch(ctx, creds, config, window) {
    const fill = (template: string, encode: (value: string) => string) =>
      template.replace(PLACEHOLDER, (_, what: string, name: string | undefined) => {
        if (!name) return encode(window[what as 'from' | 'to'].toISOString());
        if (!Object.hasOwn(creds, name)) throw new SourceError(`No saved secret is called "${name}"`);
        return encode(creds[name]!);
      });
    try {
      const headers = Object.fromEntries(
        config.headers.map((h) => {
          const value = fill(h.value, (v) => v);
          if (/[^\t\x20-\x7e\x80-\xff]/.test(value))
            throw new SourceError(
              h.value.includes('{{secret:')
                ? `The saved secret cannot be used in a header ("${h.name}"): it holds a line break or an unusual character`
                : `The header "${h.name}" holds a character that cannot be sent`,
            );
          return [h.name, value];
        }),
      );
      const body = config.body === undefined ? undefined : fill(config.body, (v) => JSON.stringify(v).slice(1, -1));
      if (body !== undefined && !config.headers.some((h) => h.name.toLowerCase() === 'content-type'))
        headers['content-type'] = 'application/json';
      const res = await ctx.fetch(fill(config.url, encodeURIComponent), {
        method: config.method,
        headers,
        body,
        allowHttp: true, // the config allows http
      });
      if (res.status < 200 || res.status > 299) throw new SourceError(`The tool answered with status ${res.status}`);
      return parsePoints(res.text, config, window, ctx.now());
    } catch (error) {
      throw masked(error, Object.values(creds));
    }
  },
};
