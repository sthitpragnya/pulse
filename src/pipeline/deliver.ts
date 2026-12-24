import type { AppDeps } from '../contracts/deps.ts';
import type { OutboundMessage } from '../contracts/messages.ts';
import { log } from '../lib/log.ts';
import { LATE_HOURS } from './digests.ts';
import { render } from './render.ts';

const AT_ONCE = 8;
const SEND_TIMEOUT_MS = 20_000;
// No send starts later than this in a run, so that the next one soon looks again for alerts, which go first.
const START_MS = 15_000;
// After the 1st, 2nd and 3rd failed attempt; the 4th is the last.
const RETRY_MINUTES = [1, 5, 15];
const ATTEMPTS = RETRY_MINUTES.length + 1;

// A 'sending' row this old was claimed by a worker that died.
const DUE = `((status = 'pending' AND not_before <= $1) OR (status = 'sending' AND claimed_at <= $1::timestamptz - interval '5 minutes'))`;

type Row = { id: string; org: string };
type Claimed = {
  kind: string;
  personId: string;
  payload: { metricId?: string; at?: string };
  attempts: number;
  thread?: { channel: string; ts: string };
};

async function claim(deps: AppDeps, row: Row, now: Date): Promise<Claimed | null> {
  return deps.db.asOrg(row.org, async (tx) => {
    const [found] = await tx.query<{ kind: string; key: string; status: string; attempts: number }>(
      `SELECT kind, dedupe_key AS key, status, attempts FROM outbox WHERE id = $2 AND ${DUE} FOR UPDATE SKIP LOCKED`,
      [now, row.id],
    );
    if (!found) return null;
    // Sends that never answered, every time: stop rather than take it up for ever.
    if (found.status === 'sending' && found.attempts >= ATTEMPTS) {
      await tx.query(`UPDATE outbox SET status = 'failed' WHERE id = $1`, [row.id]);
      return null;
    }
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
  const rendered = () => deps.db.asPerson(c.personId, (tx) => render(tx, c.kind, c.payload, deps.env.baseUrl));
  const msg = await rendered();
  if (!msg || c.kind !== 'source_failing') return msg;
  // Only now, with the recipient's level checked. Nothing to report once the source has recovered.
  const [source] = await deps.db.asOrg(org, (tx) =>
    tx.query<{ reason: string | null }>('SELECT last_error AS reason FROM metric_sources WHERE metric_id = $1', [
      c.payload.metricId,
    ]),
  );
  // The level again, last: this read may have waited.
  return source?.reason && (await rendered()) ? { ...msg, lines: [...msg.lines, `Reason: ${source.reason}`] } : null;
}

type Result = Awaited<ReturnType<AppDeps['messenger']['sendDm']>>;

type Run = { stopping: boolean };
const runs = new Map<Promise<void>, Run>();
const sending = new Set<Promise<unknown>>();

/**
 * For shutdown: resolves when the runs now going and their sends have ended, so that no result is lost. Start no new
 * run first, and bound the wait: a send that never answers never ends.
 */
export async function sendsDone(): Promise<void> {
  await Promise.allSettled(runs.keys());
  await Promise.allSettled(sending);
}

/** For shutdown: the runs now going start no new send. */
export function stopSending(): void {
  for (const run of runs.values()) run.stopping = true;
}

/** `blocked`: organizations the messenger has rate limited during this run. */
async function deliver(deps: AppDeps, row: Row, now: Date, blocked: Set<string>) {
  const c = await claim(deps, row, now);
  if (!c) return;
  const ids = { orgId: row.org, outboxId: row.id };
  // Only while the claim is still this one: a removed person's row stays skipped, a re-claimed one is not ours.
  const finish = (status: string, notBefore: Date | null = null, sent?: { channel: string; ts: string }) => {
    const record = () =>
      deps.db.asOrg(row.org, (tx) =>
        tx.query(
          `UPDATE outbox SET status = $3, not_before = coalesce($4, not_before), slack_channel = $5, slack_ts = $6
           WHERE id = $1 AND status = 'sending' AND claimed_at = $2`,
          [row.id, now, status, notBefore, sent?.channel ?? null, sent?.ts ?? null],
        ),
      );
    return record().catch(record); // a lost record sends the message again; done twice, it changes nothing
  };
  const answered = async (result: Result) => {
    if (!('undeliverable' in result)) return finish('sent', null, result);
    log.error('message undeliverable', { ...ids, reason: result.undeliverable });
    return finish('failed');
  };
  const refused = async (error: unknown) => {
    log.error('delivery failed', { ...ids, error });
    const { retryAfter } = (error ?? {}) as { retryAfter?: unknown };
    if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
      // A rate limit is not a failed attempt, and everything waiting for this organization waits it out (R87).
      blocked.add(row.org);
      const until = new Date(now.getTime() + retryAfter * 1000);
      return deps.db.asOrg(row.org, async (tx) => {
        await tx.query(
          `UPDATE outbox SET status = 'pending', attempts = attempts - 1 WHERE id = $1 AND status = 'sending'
             AND claimed_at = $2`,
          [row.id, now],
        );
        await tx.query(`UPDATE outbox SET not_before = $1 WHERE status = 'pending' AND not_before < $1`, [until]);
      });
    }
    const wait = RETRY_MINUTES[c.attempts - 1];
    if (wait === undefined) return finish('failed');
    return finish('pending', new Date(now.getTime() + wait * 60_000));
  };

  if (c.kind === 'digest' && now.getTime() - Date.parse(c.payload.at ?? '') > LATE_HOURS * 3_600_000) {
    return finish('skipped');
  }
  let send: Promise<Result>;
  try {
    const msg = await compose(deps, row.org, c);
    if (!msg) return finish('skipped');
    send = deps.messenger.sendDm(c.personId, msg, c.thread && { thread: c.thread });
  } catch (error) {
    return refused(error);
  }
  const done = send.then(answered, refused).catch((error) => log.error('delivery not recorded', { ...ids, error }));
  sending.add(done);
  void done.finally(() => sending.delete(done));
  // A slow send frees its lane, and records its result whenever it comes. Until then the row stays 'sending', so it
  // is not sent twice; a send that really hangs is taken up again after 5 minutes.
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, SEND_TIMEOUT_MS)))]);
  clearTimeout(timer);
}

/** Sends what is due, alerts before digests, several at once so that one slow send does not hold up the rest. */
export function deliverDue(deps: AppDeps, now: Date): Promise<void> {
  const run: Run = { stopping: false };
  const result = deliverAll(deps, now, run);
  runs.set(result, run);
  const ended = () => void runs.delete(result);
  result.then(ended, ended);
  return result;
}

async function deliverAll(deps: AppDeps, now: Date, run: Run) {
  const due = await deps.db.asPlatform((tx) =>
    tx.query<Row>(`SELECT id, org_id AS org FROM outbox WHERE ${DUE} ORDER BY kind = 'digest', not_before, id`, [now]),
  );
  const started = performance.now();
  let next = 0;
  const blocked = new Set<string>();
  const lane = async () => {
    while (next < due.length && !run.stopping && performance.now() - started < START_MS) {
      const row = due[next++]!;
      if (blocked.has(row.org)) continue;
      // Claims are dated when made, not when the run began, or a long run's claims would look abandoned.
      const at = new Date(now.getTime() + Math.floor((performance.now() - started) / 1000) * 1000);
      // A row left 'sending' is taken again after 5 minutes.
      await deliver(deps, row, at, blocked).catch((error) =>
        log.error('delivery failed', { orgId: row.org, outboxId: row.id, error }),
      );
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
}
