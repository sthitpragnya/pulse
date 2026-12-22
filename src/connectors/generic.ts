// Any HTTP and JSON API (PRD §5.2). Also home of the masking every connector's errors go through.
import { genericConfig, genericCredentials, type GenericConfig, type GenericCredentials } from '../contracts/configs.ts';
import { SourceError, type Connector, type Point } from '../contracts/connector.ts';
import { readPath } from './jsonPath.ts';

/** `text` with every secret replaced, also as it reads in a URL or in JSON. */
export function mask(text: string, secrets: string[]): string {
  return secrets
    .flatMap((s) => {
      const url = encodeURIComponent(s.toWellFormed());
      const json = JSON.stringify(s).slice(1, -1);
      // Also as tools echo them: `'` encoded by a URL parser, a form's `+` for a space, and JSON's optional `\/`.
      const form = new URLSearchParams({ s }).toString().slice(2);
      return [s, url, url.replaceAll("'", '%27'), form, json, json.replaceAll('/', '\\/')];
    })
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((out, form) => out.replaceAll(form, '•••'), text);
}

/** A new error of the same kind with nothing of the old one but its masked message: no stack, no cause. */
export function masked(error: unknown, secrets: string[]): Error {
  const text = mask(error instanceof Error ? error.message : 'Fetch failed', secrets);
  return error instanceof SourceError ? new SourceError(text) : new Error(text);
}

const PLACEHOLDER = /\{\{(from|to|secret:([A-Za-z0-9_-]{1,64}))\}\}/g;
// A date, or a date and time; without an offset it is read as UTC, whatever this machine's zone is.
const ISO = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

function toNumber(value: unknown): number {
  return typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
}

function toTime(value: unknown): number {
  const match = typeof value === 'string' ? ISO.exec(value) : null;
  return match ? Date.parse(match[1] && !match[4] ? `${value}Z` : (value as string)) : NaN;
}

const COMBINE: Record<GenericConfig['combine'], (values: number[]) => number> = {
  sum: (v) => v.reduce((a, b) => a + b, 0),
  average: (v) => v.reduce((a, b) => a + b, 0) / v.length,
  last: (v) => v.at(-1)!,
  count: (v) => v.length,
};

function parsePoints(text: string, config: GenericConfig, to: Date): Point[] {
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
  const times = config.timestampPath ? readPath(json, config.timestampPath).map(toTime) : values.map(() => end);
  if (times.length !== values.length || !times.every(Number.isFinite))
    throw new SourceError(`No time for every number at "${config.timestampPath}"`);

  // Rows that share a time are combined: a metric has one point per time.
  const byTime = new Map<number, number[]>();
  times.forEach((time, i) => byTime.set(time, [...(byTime.get(time) ?? []), values[i]!]));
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
      const headers = Object.fromEntries(config.headers.map((h) => [h.name, fill(h.value, (v) => v)]));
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
      return parsePoints(res.text, config, window.to);
    } catch (error) {
      throw masked(error, Object.values(creds));
    }
  },
};
