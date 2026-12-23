import type { Context } from 'hono';
import type { z } from 'zod';
import type { Tx } from '../lib/db.ts';
import { log } from '../lib/log.ts';
import { api, type apiError, type auditAction } from './api.ts';

export type Level = 0 | 1 | 2 | 3;

export type ErrorCode = z.infer<typeof apiError>['error'];
export type AuditAction = z.infer<typeof auditAction>;

/** app.ts turns these into `{ error: code, message? }`. `message` reaches the client, so it must be safe to show. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly shown: string | undefined;
  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
    this.shown = message;
  }
}
// No message: a hidden thing must look exactly like one that does not exist.
export class NotFound extends ApiError {
  constructor() {
    super('not_found');
  }
}
export class Forbidden extends ApiError {
  constructor() {
    super('forbidden');
  }
}

/** Validates a request query (for a body use parseBody), answering `invalid` otherwise. */
export function parseRequest<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  // Zod's issues can name keys the caller sent, so none of them are passed on.
  if (!result.success) throw new ApiError('invalid');
  return result.data;
}

/**
 * The validated JSON body. Use this, not c.req.json(): the parser's error quotes the body, password and all, and
 * would be logged. A route that takes nothing still needs `{}`.
 */
export async function parseBody<T>(c: Context<any>, schema: z.ZodType<T>): Promise<T> {
  return parseRequest(schema, await c.req.json().catch(() => undefined));
}

/**
 * Every JSON route answers through this: nothing outside the route's response contract leaves the server.
 * Dates become ISO strings first.
 */
export function reply(c: Context<any>, route: keyof typeof api, data: unknown): Response {
  const result = api[route].response.safeParse(JSON.parse(JSON.stringify(data)));
  if (result.success) return c.json(result.data as object);
  // Field names only: the issues' messages and inputs can hold values.
  const fields = result.error.issues.flatMap((i) =>
    (i.code === 'unrecognized_keys' ? i.keys.map((k) => [...i.path, k]) : [i.path]).map((p) => p.join('.')),
  );
  log.error('response does not match its contract', { route, fields });
  throw new ApiError('internal');
}

export async function requireLevel(tx: Tx, personId: string, metricId: string, min: Level): Promise<void> {
  const [row] = await tx.query<{ level: Level }>('SELECT app.effective_level($1, $2) AS level', [personId, metricId]);
  if (!row!.level) throw new NotFound();
  if (row!.level < min) throw new Forbidden();
}

export async function requireAdmin(tx: Tx, personId: string): Promise<void> {
  const [row] = await tx.query<{ admin: boolean }>('SELECT app.is_admin($1) AS admin', [personId]);
  if (!row!.admin) throw new Forbidden();
}

/** Only in asOrg. actorId is the signed-in person, never request input (R18); null when nobody in Pulse did it. */
export async function audit(tx: Tx, actorId: string | null, action: AuditAction, target: string, detail: object = {}): Promise<void> {
  await tx.query(
    'INSERT INTO audit_log (org_id, actor_person_id, action, target, detail) VALUES (app.current_org(), $1, $2, $3, $4)',
    [actorId, action, target, JSON.stringify(detail)],
  );
}

/** For `.catch` on one query: answers the Postgres errors it is expected to raise, by code. */
export const refuse = (answers: Record<string, ApiError>) => (error: unknown): never => {
  throw answers[(error as { code?: string }).code ?? ''] ?? error;
};

/** For every lock in this transaction: waiting requests hold connections that other organizations need (R97). */
export const limitWait = (tx: Tx) => tx.query("SET LOCAL lock_timeout = '3s'");
export const tooBusy = refuse({
  '55P03': new ApiError('conflict', 'Another change is still running. Please try again.'),
});

/**
 * Only in asOrg, with the metric's row locked. Adds and removes direct personal Own grants, each audited as Access does.
 * A metric that has an owner keeps one (R99).
 */
export async function changeOwners(tx: Tx, actorId: string, metricId: string, add: string[], remove: string[]): Promise<void> {
  const owned = async () => (await tx.query('SELECT app.metric_owners($1)', [metricId])).length > 0;
  const before = remove.length > 0 && (await owned());
  const changed = await tx.query<{ id: string; person: string; added: boolean }>(
    `WITH made AS (
       INSERT INTO grants (org_id, who_kind, person_id, metric_id, level, granted_by)
       SELECT app.current_org(), 'person', p, $1, 3, $2 FROM unnest($3::uuid[]) p ON CONFLICT DO NOTHING RETURNING id, person_id
     ), gone AS (
       DELETE FROM grants WHERE metric_id = $1 AND who_kind = 'person' AND level = 3 AND person_id = ANY($4::uuid[])
       RETURNING id, person_id
     )
     SELECT id, person_id AS person, true AS added FROM made UNION ALL SELECT id, person_id, false FROM gone`,
    [metricId, actorId, add, remove],
  );
  // Thrown inside the transaction, so the grants stay.
  if (before && !(await owned())) throw new ApiError('conflict', 'A metric needs at least one owner');
  for (const { id, person, added } of changed) {
    const [names] = await tx.query<{ name: string; whoName: string }>(
      'SELECT m.name, coalesce(p.name, p.email) AS "whoName" FROM metrics m, persons p WHERE m.id = $1 AND p.id = $2',
      [metricId, person],
    );
    await audit(tx, actorId, added ? 'grant.add' : 'grant.remove', id, {
      ...names,
      who: { kind: 'person', personId: person },
      what: { metricId },
      level: 3,
      ...(added && person === actorId && { self_grant: true }),
    });
  }
}
