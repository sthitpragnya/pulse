import type { AppDeps } from '../contracts/deps.ts';
import type { OutboundMessage } from '../contracts/messages.ts';
import { log } from '../lib/log.ts';
import { withTimeout } from './fetch.ts';
import { render } from './render.ts';

const AT_ONCE = 8;
const SEND_TIMEOUT_MS = 20_000;
// After the 1st, 2nd and 3rd failed attempt; the 4th is the last.
const RETRY_MINUTES = [1, 5, 15];

// A 'sending' row this old was claimed by a worker that died.
const DUE = `((status = 'pending' AND not_before <= $1) OR (status = 'sending' AND claimed_at <= $1::timestamptz - interval '5 minutes'))`;

type Row = { id: string; org: string };
type Claimed = {
  kind: string;
  personId: string;
  payload: { metricId?: string };
  attempts: number;
  thread?: { channel: string; ts: string };
};

async function claim(deps: AppDeps, row: Row, now: Date): Promise<Claimed | null> {
  return deps.db.asOrg(row.org, async (tx) => {
    const [found] = await tx.query<{ kind: string; key: string }>(
      `SELECT kind, dedupe_key AS key FROM outbox WHERE id = $2 AND ${DUE} FOR UPDATE SKIP LOCKED`,
      [now, row.id],
    );
    if (!found) return null;
    let thread: Claimed['thread'];
    if (found.kind === 'alert_resolved') {
      // It answers the "fired" message: after it, in its thread, and never without it.
      const [fired] = await tx.query<{ status: string; channel: string; ts: string }>(
        'SELECT status, slack_channel AS channel, slack_ts AS ts FROM outbox WHERE dedupe_key = $1',
        [found.key.replace(':resolved:', ':fired:')],
      );
      if (fired?.status === 'pending' || fired?.status === 'sending') return null;
      if (fired?.status !== 'sent') {
        await tx.query(`UPDATE outbox SET status = 'skipped' WHERE id = $1`, [row.id]);
        return null;
      }
      thread = { channel: fired.channel, ts: fired.ts };
    }
    const [claimed] = await tx.query<Claimed>(
      `UPDATE outbox SET status = 'sending', claimed_at = $2, attempts = attempts + 1 WHERE id = $1
       RETURNING kind, person_id AS "personId", payload, attempts`,
      [row.id, now],
    );
    return { ...claimed!, thread };
  });
}

/** Rendered as the recipient, so that access is what it is now. Null: skip. */
async function compose(deps: AppDeps, org: string, c: Claimed): Promise<OutboundMessage | null> {
  const msg = await deps.db.asPerson(c.personId, (tx) => render(tx, c.kind, c.payload, deps.env.baseUrl));
  if (!msg || c.kind !== 'source_failing') return msg;
  // Only now, with the recipient's level checked. Nothing to report once the source has recovered.
  const [source] = await deps.db.asOrg(org, (tx) =>
    tx.query<{ reason: string | null }>('SELECT last_error AS reason FROM metric_sources WHERE metric_id = $1', [
      c.payload.metricId,
    ]),
  );
  return source?.reason ? { ...msg, lines: [...msg.lines, `Reason: ${source.reason}`] } : null;
}

async function deliver(deps: AppDeps, row: Row, now: Date) {
  const c = await claim(deps, row, now);
  if (!c) return;
  // Only while the claim is still this one: a removed person's row stays skipped, a re-claimed one is not ours.
  const finish = (status: string, notBefore: Date | null = null, sent?: { channel: string; ts: string }) =>
    deps.db.asOrg(row.org, (tx) =>
      tx.query(
        `UPDATE outbox SET status = $3, not_before = coalesce($4, not_before), slack_channel = $5, slack_ts = $6
         WHERE id = $1 AND status = 'sending' AND claimed_at = $2`,
        [row.id, now, status, notBefore, sent?.channel ?? null, sent?.ts ?? null],
      ),
    );
  try {
    const msg = await compose(deps, row.org, c);
    if (!msg) return void (await finish('skipped'));
    const result = await withTimeout(
      deps.messenger.sendDm(c.personId, msg, c.thread && { thread: c.thread }),
      SEND_TIMEOUT_MS,
    );
    if ('undeliverable' in result) await finish('failed');
    else await finish('sent', null, result);
  } catch (error) {
    log.error('delivery failed', { orgId: row.org, outboxId: row.id, error });
    const wait = RETRY_MINUTES[c.attempts - 1];
    if (wait === undefined) return void (await finish('failed'));
    const { retryAfter } = (error ?? {}) as { retryAfter?: unknown };
    const seconds = Math.max(wait * 60, typeof retryAfter === 'number' ? retryAfter : 0);
    await finish('pending', new Date(now.getTime() + seconds * 1000));
  }
}

/** Sends what is due, several at once, so that one slow send does not hold up the rest. */
export async function deliverDue(deps: AppDeps, now: Date): Promise<void> {
  const due = await deps.db.asPlatform((tx) =>
    tx.query<Row>(`SELECT id, org_id AS org FROM outbox WHERE ${DUE} ORDER BY not_before, id`, [now]),
  );
  const started = performance.now();
  let next = 0;
  const lane = async () => {
    while (next < due.length) {
      const row = due[next++]!;
      // Claims are dated when made, not when the run began, or a long run's claims would look abandoned.
      const at = new Date(now.getTime() + Math.floor((performance.now() - started) / 1000) * 1000);
      // A row left 'sending' is taken again after 5 minutes.
      await deliver(deps, row, at).catch((error) =>
        log.error('delivery failed', { orgId: row.org, outboxId: row.id, error }),
      );
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
}
