import type { z } from 'zod';
import type { Tx } from '../lib/db.ts';
import type { apiError } from './api.ts';

export type Level = 0 | 1 | 2 | 3;

export type ErrorCode = z.infer<typeof apiError>['error'];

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

/**
 * Validates a request body or query, answering `invalid` otherwise. For a body pass
 * `await c.req.json().catch(() => undefined)`, so that broken JSON is `invalid` too.
 */
export function parseRequest<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  // Zod's issues can name keys the caller sent, so none of them are passed on.
  if (!result.success) throw new ApiError('invalid');
  return result.data;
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

/** Only in asOrg. actorId is the signed-in person, never request input (R18). */
export async function audit(tx: Tx, actorId: string, action: string, target: string, detail: object = {}): Promise<void> {
  await tx.query(
    'INSERT INTO audit_log (org_id, actor_person_id, action, target, detail) VALUES (app.current_org(), $1, $2, $3, $4)',
    [actorId, action, target, JSON.stringify(detail)],
  );
}
