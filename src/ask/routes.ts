import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { parseBody, parseRequest, reply, requireAdmin } from '../contracts/access.ts';
import { api } from '../contracts/api.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { PersonVars } from '../contracts/session.ts';

const PAGE = 50;

export function routes(deps: AppDeps): Hono {
  const app = new Hono();
  // Looked up per request: the app is also built without every dependency (tests/foundation).
  const signedIn = createMiddleware<{ Variables: PersonVars }>((c, next) => deps.session.requirePerson(c, next));

  app.post('/api/ask', signedIn, async (c) => {
    const { question, metricId } = await parseBody(c, api['POST /api/ask'].request);
    const out = await deps.ask({ personId: c.get('personId'), question, surface: 'web', ...(metricId && { metricId }) });
    return reply(c, 'POST /api/ask', out);
  });

  // app.admin_ask_log() hides a reply from an admin who cannot see every metric in it (R9).
  app.get('/api/admin/ask-log', signedIn, async (c) => {
    const { before, limit = PAGE } = parseRequest(api['GET /api/admin/ask-log'].request, c.req.query());
    const personId = c.get('personId');
    const entries = await deps.db.asPerson(personId, async (tx) => {
      await requireAdmin(tx, personId);
      return tx.query(
        `SELECT id, person_id AS "personId", surface, question, metric_ids AS "metricIds", reply,
           reply_hidden AS "replyHidden", fallback_used AS "fallbackUsed", cost_usd AS "costUsd", at
         FROM app.admin_ask_log() WHERE $1::timestamptz IS NULL OR at < $1 ORDER BY at DESC, id LIMIT $2`,
        [before ?? null, limit],
      );
    });
    return reply(c, 'GET /api/admin/ask-log', { entries });
  });

  return app;
}
