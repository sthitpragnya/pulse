import type { z } from 'zod';

export type Grain = 'instant' | 'day' | 'week';
export type Rollup = 'avg' | 'sum' | 'last' | 'max';

export type Point = { ts: Date; value: number };

export type SafeFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; allowHttp?: boolean },
) => Promise<{ status: number; headers: Headers; text: string; ms: number }>;

export interface ConnectorCtx {
  fetch: SafeFetch;
  now(): Date;
}

export interface Connector<C = any, M = any> {
  kind: string;
  displayName: string;
  credentialFields: { key: string; label: string; secret: boolean; multiline?: boolean }[];
  credentialsSchema: z.ZodType<C>;
  configSchema: z.ZodType<M>;
  metricTemplates: {
    id: string;
    name: string;
    description: string;
    unit: string;
    grain: Grain;
    rollup: Rollup;
    cadenceSeconds: number;
    settleMinutes: number;
    config: Partial<M>;
  }[];
  test(ctx: ConnectorCtx, creds: C): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Zone of the source's days, stored on the metric. */
  timeZone?(ctx: ConnectorCtx, creds: C): Promise<string>;
  /** The grains its points make sense at (R93); any when left out. */
  grains?: Grain[];
  fetch(ctx: ConnectorCtx, creds: C, config: M, window: { from: Date; to: Date; timeZone?: string }): Promise<Point[]>;
}

/**
 * A failure whose `reason` is safe to store and show to a metric's owners: our own words or a short status such as
 * `permission denied`, never a secret, a response body or a parser message.
 */
export class SourceError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason.slice(0, 200);
  }
}

/** Connectors implements, Pipeline calls. Throws SourceError when the reason may be shown. */
export type FetchSource = (orgId: string, sourceId: string, window: { from: Date; to: Date }) => Promise<Point[]>;
