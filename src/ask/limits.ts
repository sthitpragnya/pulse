// The two limits (PRD 7.3): questions per person per hour, and AI spend per organization per calendar month. Both are
// counted from ask_log, so they hold across processes and restarts.
import type { Ask } from '../contracts/ask.ts';
import type { Db } from '../lib/db.ts';
import type { Env } from '../lib/env.ts';
import { type Llm, MAX_OUTPUT_TOKENS } from './llm.ts';

export const MAX_PER_HOUR = 30;

/** Writes the log row before anything else happens, so a question counts even if it never finishes. Null when over. */
export function startQuestion(
  db: Db,
  orgId: string,
  { personId, surface, question }: Parameters<Ask>[0],
): Promise<string | null> {
  return db.asOrg(orgId, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [personId]);
    const [{ asked }] = (await tx.query<{ asked: number }>(
      `SELECT count(*)::int AS asked FROM ask_log WHERE person_id = $1 AND at > now() - interval '1 hour'`,
      [personId],
    )) as [{ asked: number }];
    if (asked >= MAX_PER_HOUR) return null;
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO ask_log (org_id, person_id, surface, question) VALUES (app.current_org(), $1, $2, $3) RETURNING id`,
      [personId, surface, question],
    );
    return row!.id;
  });
}

export class CapReached extends Error {}
/** The call to the provider threw. It carries nothing of the provider's error. */
export class ModelFailed extends Error {}

/**
 * The model with each call paid for on the question's log row (R65, R71): the most it could cost is booked first,
 * and corrected only when the call returns. A failed call, or a process that dies, leaves the booking.
 */
export function metered(llm: Llm, db: Db, orgId: string, rowId: string, ai: Env['ai']): Llm {
  const inPrice = (ai?.inputUsdPerMtok ?? 0) / 1e6;
  const outPrice = (ai?.outputUsdPerMtok ?? 0) / 1e6;
  const add = 'UPDATE ask_log SET cost_usd = cost_usd + $2 WHERE id = $1';
  return {
    async call(request) {
      // A token is at least one byte, so the bytes sent (and some framing) bound the input tokens.
      const most = (Buffer.byteLength(JSON.stringify(request)) + 500) * inPrice + MAX_OUTPUT_TOKENS * outPrice;
      await db.asOrg(orgId, async (tx) => {
        // One booking at a time per organization, so questions asked at once see each other's.
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended(app.current_org()::text, 2))');
        const [month] = await tx.query<{ over: boolean }>(
          `SELECT (SELECT coalesce(sum(cost_usd), 0) FROM ask_log WHERE at >= date_trunc('month', now(), 'UTC'))
             >= ai_monthly_cap_usd AS over FROM app_settings`,
        );
        if (month!.over) throw new CapReached();
        await tx.query(add, [rowId, most]);
      });
      const result = await llm.call(request).catch(() => {
        throw new ModelFailed();
      });
      await db.asOrg(orgId, (tx) => tx.query(add, [rowId, result.costUsd - most]));
      return result;
    },
  };
}
