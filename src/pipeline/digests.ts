import type { AppDeps } from '../contracts/deps.ts';
import { log } from '../lib/log.ts';

// A digest later than this is not worth sending; the day is skipped.
export const LATE_HOURS = 6;

/** Queues one digest per person and local date, once their digest time has passed. Its content is made at send time. */
export async function queueDigests(deps: AppDeps, now: Date): Promise<void> {
  // Yesterday's date too: an evening digest may still be due after midnight. Postgres resolves the clock changes.
  const due = await deps.db.asPlatform((tx) =>
    tx.query<{ org: string; people: string[]; keys: string[] }>(
      `SELECT p.org_id AS org, array_agg(p.id) AS people,
         array_agg('digest:' || p.id || ':' || to_char(d.day, 'YYYY-MM-DD')) AS keys
       FROM persons p
       CROSS JOIN LATERAL (SELECT ($1::timestamptz AT TIME ZONE p.time_zone)::date - n AS day
         FROM generate_series(0, 1) n) d
       WHERE p.status = 'active'
         AND (d.day + p.digest_time) AT TIME ZONE p.time_zone
           BETWEEN $1::timestamptz - make_interval(hours => $2) AND $1::timestamptz
       GROUP BY p.org_id`,
      [now, LATE_HOURS],
    ),
  );
  for (const { org, people, keys } of due) {
    try {
      await deps.db.asOrg(org, (tx) =>
        tx.query(
          `INSERT INTO outbox (org_id, kind, person_id, payload, dedupe_key, not_before)
           SELECT app.current_org(), 'digest', t.person, $3::jsonb, t.key, $4
           FROM unnest($1::uuid[], $2::text[]) AS t(person, key)
           ON CONFLICT (org_id, dedupe_key) DO NOTHING`,
          [people, keys, JSON.stringify({ at: now }), now],
        ),
      );
    } catch (error) {
      log.error('queueing digests failed', { orgId: org, error });
    }
  }
}
