// The connectors, and the one place stored credentials are decrypted and handed to one.
import type { Connector, ConnectorCtx, FetchSource, Grain, Point } from '../contracts/connector.ts';
import { SourceError } from '../contracts/connector.ts';
import type { AppDeps } from '../contracts/deps.ts';
import { decryptJson, encryptJson } from '../lib/crypto.ts';
import type { Env } from '../lib/env.ts';
import { instant, resolvePeriod, wall } from '../metrics/periods.ts';
import { ga4 } from './ga4.ts';
import { generic, mask, masked } from './generic.ts';
import { createSafeFetch } from './safeFetch.ts';

export const connectors = new Map<string, Connector>([generic, ga4].map((c) => [c.kind, c]));

export type StoredConnection = { id: string; kind: string; credentials: Buffer };
type Creds = Record<string, unknown>;

/** Bound to the organization and the connection, so a copied blob does not decrypt elsewhere. */
const aad = (orgId: string, connectionId: string) => `connection:${orgId}:${connectionId}`;
export const sealCredentials = (orgId: string, connectionId: string, creds: unknown) =>
  encryptJson(creds, aad(orgId, connectionId));
export const openCredentials = (orgId: string, c: { id: string; credentials: Buffer }) =>
  decryptJson<Creds>(c.credentials, aad(orgId, c.id));

export const connectorCtx = (env: Env): ConnectorCtx => ({
  fetch: createSafeFetch({ allowHosts: env.allowPrivateHosts }),
  now: () => new Date(),
});

/** A field is secret unless its connector says otherwise; the generic one names none, so all of them are. */
export const secretKeys = (connector: Connector | undefined, creds: Creds) =>
  Object.keys(creds).filter((key) => connector?.credentialFields.find((f) => f.key === key)?.secret !== false);
const secretValues = (connector: Connector, creds: Creds) =>
  secretKeys(connector, creds).map((key) => creds[key]).filter((v) => typeof v === 'string');

export async function testConnection(
  env: Env,
  orgId: string,
  c: StoredConnection,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const failed = (reason: string) => ({ ok: false as const, reason: reason.slice(0, 200) });
  let secrets: string[] = [];
  try {
    const connector = connectors.get(c.kind)!;
    const creds = openCredentials(orgId, c);
    secrets = secretValues(connector, creds);
    const result = await connector.test(connectorCtx(env), creds);
    return result.ok ? { ok: true } : failed(mask(result.reason, secrets));
  } catch (error) {
    // Only a SourceError may be shown: anything else can quote a response or a parser.
    return failed(error instanceof SourceError ? mask(error.message, secrets) : 'The connection test failed');
  }
}

/** Throws a masked SourceError when the reason may be shown, and an error without details otherwise. */
export async function fetchPoints(
  env: Env,
  orgId: string,
  c: StoredConnection,
  config: unknown,
  window: { from: Date; to: Date; timeZone?: string },
  /** Told the start of the generic connector's reply, secrets masked: for a preview only, never to keep (R63). */
  onSample?: (sample: string) => void,
): Promise<Point[]> {
  const connector = connectors.get(c.kind);
  if (!connector) throw new Error('unknown connector kind');
  let secrets: string[] = [];
  try {
    const creds = openCredentials(orgId, c);
    secrets = secretValues(connector, creds);
    const ctx = connectorCtx(env);
    if (onSample && connector === generic) {
      const send = ctx.fetch;
      ctx.fetch = async (url, init) => {
        const res = await send(url, init);
        onSample(mask(res.text, secrets)); // masked, then cut: cutting first could leave part of a secret
        return res;
      };
    }
    return await connector.fetch(ctx, creds, connector.configSchema.parse(config), window);
  } catch (error) {
    if (error instanceof SourceError) throw masked(error, secrets);
    // Pipeline logs this one, so it names the kind of failure and nothing it was said about.
    throw new Error(`The ${c.kind} connector failed (${error instanceof Error ? error.name : typeof error})`);
  }
}

/**
 * The start of the local week, day or, for an instant metric, hour that holds `t`. A window that starts there never
 * has a tool that groups by period replace a full count with part of one (R75).
 */
export function periodStart(t: Date, grain: Grain, timeZone: string): Date {
  if (grain !== 'instant') return resolvePeriod(grain === 'week' ? 'this-week' : 'today', timeZone, t).from;
  const reading = wall(t.getTime(), timeZone);
  return new Date(instant(reading - (reading % 3_600_000), timeZone));
}

const MAX_CATCH_UP_MS = 30 * 86_400_000;

export function createFetchSource(deps: AppDeps): FetchSource {
  return async (orgId, sourceId, window) => {
    const [source] = await deps.db.asOrg(orgId, (tx) =>
      tx.query<{
        id: string;
        kind: string;
        credentials: Buffer | null;
        config: unknown;
        grain: Grain;
        timeZone: string;
        createdAt: Date;
        lastSuccessAt: Date | null;
      }>(
        `SELECT c.id, c.kind, c.credentials_encrypted AS credentials, s.config, m.grain, m.time_zone AS "timeZone",
           s.created_at AS "createdAt", s.last_success_at AS "lastSuccessAt"
         FROM metric_sources s JOIN connections c ON c.id = s.connection_id JOIN metrics m ON m.id = s.metric_id
         WHERE s.id = $1 AND c.status <> 'removed' AND m.archived_at IS NULL`,
        [sourceId],
      ),
    );
    if (!source?.credentials) throw new SourceError('The metric or its connection was removed');
    const { grain, timeZone } = source;
    // A first fetch that failed for a while, also after a restart (R94), still reads what it would have read then.
    const waited =
      grain === 'instant' || source.lastSuccessAt ? 0 : window.to.getTime() - source.createdAt.getTime();
    const from = new Date(window.from.getTime() - Math.min(Math.max(waited, 0), MAX_CATCH_UP_MS));
    return fetchPoints(deps.env, orgId, { ...source, credentials: source.credentials }, source.config, {
      from: periodStart(from, grain, timeZone),
      to: window.to,
      timeZone,
    });
  };
}
