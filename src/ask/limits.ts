// The two limits (PRD 7.3): questions per person per hour, and AI spend per organization per calendar month. Both are
// counted from ask_log, so they hold across processes and restarts.
import type { Ask } from '../contracts/ask.ts';
import type { Db } from '../lib/db.ts';
import type { Env } from '../lib/env.ts';
import { log } from '../lib/log.ts';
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

export class CapReached extends Error {
  /** False when only bookings still in flight reach the cap, so a later question may go through. */
  readonly spent: boolean;
  constructor(spent: boolean) {
    super();
    this.spent = spent;
  }
}
/** A model call gave nothing usable. The message is a fixed code, never anything from the provider. */
export class ModelFailed extends Error {}

/**
 * The model with each call paid for on the question's log row (R65, R71): the most it could cost is booked first,
 * and corrected only when the call returns. A call the provider refused with a 4xx was not billed (R79); any other
 * failure, or a process that dies, leaves the booking.
 */
export function metered(llm: Llm, db: Db, orgId: string, rowId: string, ai: Env['ai']): Llm {
  const inPrice = (ai?.inputUsdPerMtok ?? 0) / 1e6;
  const outPrice = (ai?.outputUsdPerMtok ?? 0) / 1e6;
  const add = 'UPDATE ask_log SET cost_usd = cost_usd + $2 WHERE id = $1';
  // A booking that cannot be corrected stays, which is the safe side: the answer still goes out.
  const correct = (by: number) =>
    db
      .asOrg(orgId, (tx) => tx.query(add, [rowId, by]))
      .catch(() => log.error('ask cost not corrected', { code: 'ai_cost_not_corrected' }));
  return {
    async call(request) {
      // A token is at least one byte, so the bytes sent (and some framing) bound the input tokens.
      const most = (Buffer.byteLength(JSON.stringify(request)) + 500) * inPrice + MAX_OUTPUT_TOKENS * outPrice;
      await db.asOrg(orgId, async (tx) => {
        // One booking at a time per organization, so questions asked at once see each other's.
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended(app.current_org()::text, 2))');
        const [month] = await tx.query<{ over: boolean; spent: boolean }>(
          `SELECT m.total >= s.ai_monthly_cap_usd AS over, m.settled >= s.ai_monthly_cap_usd AS spent
           FROM app_settings s, (
             SELECT coalesce(sum(cost_usd), 0) AS total,
               coalesce(sum(cost_usd) FILTER (WHERE reply IS NOT NULL), 0) AS settled
             FROM ask_log WHERE at >= date_trunc('month', now(), 'UTC')) m`,
        );
        if (month!.over) throw new CapReached(month!.spent);
        await tx.query(add, [rowId, most]);
      });
      const result = await llm.call(request).catch(async (error: { status?: number }) => {
        if (error.status && error.status >= 400 && error.status < 500) await correct(-most);
        throw new ModelFailed('ai_call_failed');
      });
      await correct(result.costUsd - most);
      return result;
    },
  };
}
