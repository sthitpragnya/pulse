import type { Tx } from '../lib/db.ts';

export type Level = 0 | 1 | 2 | 3;

/** The error handler answers these with fixed bodies, so nothing in the message reaches a client. */
export class NotFound extends Error {}
export class Forbidden extends Error {}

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
