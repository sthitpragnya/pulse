import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { api } from '../contracts/api.ts';
import { ApiError, NotFound, parseBody, reply, requireAdmin } from '../contracts/access.ts';
import type { AppDeps } from '../contracts/deps.ts';
import type { PersonVars } from '../contracts/session.ts';
import { paths, toolsErrorLink } from '../contracts/paths.ts';
import { log } from '../lib/log.ts';
import { claim, onClick, onCommand, onEvent } from './events.ts';
import { completeInstall, liveWorkspace, newState, revokeIfDead, SCOPES, SlackError, validState } from './install.ts';
import { validSignature } from './verify.ts';

const COOKIE = 'pulse_slack_state';

export function routes(deps: AppDeps): Hono {
  const app = new Hono();
  // deps are read per request: building the app must not need them.
  const requirePerson = createMiddleware<{ Variables: PersonVars }>((c, next) => deps.session.requirePerson(c, next));
  const admin = (orgId: string, personId: string) => deps.db.asOrg(orgId, (tx) => requireAdmin(tx, personId));
  const settings = () => {
    if (!deps.env.slack) throw new NotFound();
    return deps.env.slack;
  };
  const cookie = () =>
    ({ path: '/slack', httpOnly: true, sameSite: 'Lax', secure: deps.env.baseUrl.startsWith('https:') }) as const;

  app.get('/slack/install', requirePerson, async (c) => {
    const slack = settings();
    const { orgId, personId } = c.var;
    await admin(orgId, personId);
    const state = newState(slack.clientSecret, orgId, personId);
    setCookie(c, COOKIE, state, { ...cookie(), maxAge: 600 });
    const url = new URL('https://slack.com/oauth/v2/authorize');
    url.search = String(
      new URLSearchParams({
        client_id: slack.clientId,
        scope: SCOPES.join(','),
        state,
        redirect_uri: `${deps.env.baseUrl}/slack/oauth`,
      }),
    );
    return c.redirect(url.href);
  });

  app.get('/slack/oauth', requirePerson, async (c) => {
    const slack = settings();
    const { orgId, personId } = c.var;
    const state = c.req.query('state') ?? '';
    const sent = getCookie(c, COOKIE) ?? '';
    try {
      if (!state || !validState(slack.clientSecret, state, sent, orgId, personId)) throw new ApiError('forbidden');
      deleteCookie(c, COOKIE, cookie()); // only now: another tab's cookie must survive a stale state
      await admin(orgId, personId);
      if (c.req.query('error')) throw new ApiError('forbidden'); // declined at Slack
      const code = c.req.query('code');
      if (!code) throw new ApiError('invalid');
      await completeInstall(deps, orgId, personId, code);
    } catch (error) {
      const known =
        error instanceof ApiError ? error.code
        : (error as { code?: string }).code === '23505' ? 'conflict'
        : error instanceof SlackError ? 'invalid'
        : 'internal';
      if (error instanceof SlackError) log.error('slack install failed', { code: error.code });
      else if (known === 'internal') log.error('slack install failed', { error });
      return c.redirect(toolsErrorLink(deps.env.baseUrl, known));
    }
    return c.redirect(`${deps.env.baseUrl}${paths.tools}`);
  });

  app.get('/api/admin/slack', requirePerson, async (c) => {
    const { orgId, personId } = c.var;
    const workspaces = await deps.db.asOrg(orgId, async (tx) => {
      await requireAdmin(tx, personId);
      return tx.query(
        `SELECT id, team_id AS "teamId", name, installed_by AS "installedBy", created_at AS "createdAt",
           removed_at AS "removedAt" FROM slack_workspaces ORDER BY created_at`,
      );
    });
    return reply(c, 'GET /api/admin/slack', { configured: !!deps.env.slack, workspaces });
  });

  // Nothing of a request from Slack is read before its signature holds.
  const signed = createMiddleware(async (c, next) => {
    const raw = Buffer.from(await c.req.arrayBuffer());
    const secret = deps.env.slack?.signingSecret;
    const header = (name: string) => c.req.header(name) ?? '';
    if (!secret || !validSignature(secret, header('x-slack-request-timestamp'), header('x-slack-signature'), raw)) {
      throw new ApiError('unauthenticated');
    }
    await next();
  });
  const limit = bodyLimit({
    maxSize: 1024 * 1024,
    onError: () => {
      throw new ApiError('invalid');
    },
  });

  app.post('/slack/events', limit, signed, (c) => events(c));
  const form = async (c: Context) => new URLSearchParams(await c.req.text());
  app.post('/slack/commands', limit, signed, async (c) => {
    await onCommand(deps, await form(c));
    return c.body(null, 200); // an empty answer shows nothing; the rest goes to response_url
  });
  app.post('/slack/interactions', limit, signed, async (c) => {
    let payload: Record<string, any>;
    try {
      payload = JSON.parse((await form(c)).get('payload') ?? '') ?? {};
    } catch {
      throw new ApiError('invalid'); // the parser's message would quote the payload
    }
    await onClick(deps, payload);
    return reply(c, 'POST /slack/interactions', {});
  });

  async function events(c: Context) {
    const body = (await parseBody(c, api['POST /slack/events'].request)) as Record<string, any>;
    if (body.type === 'url_verification') return reply(c, 'POST /slack/events', { challenge: body.challenge });
    const { team_id: teamId, event_id: eventId, event } = body;
    // Slack only reports our own app's tokens, so any revoked bot token is ours.
    const gone = event?.type === 'app_uninstalled' || (event?.type === 'tokens_revoked' && event.tokens?.bot?.length > 0);
    if (body.type === 'event_callback' && gone) {
      const workspace = await liveWorkspace(deps, String(teamId));
      if (workspace && typeof eventId === 'string' && /^\w{1,100}$/.test(eventId)) {
        // A redelivery or a replay does nothing. Not awaited: Slack wants its answer within 3 seconds.
        if (await claim(deps, workspace.orgId, eventId)) {
          void revokeIfDead(deps, workspace, event.type).catch((error) => log.error('slack uninstall failed', { error }));
        }
      }
    } else if (body.type === 'event_callback') await onEvent(deps, body);
    return reply(c, 'POST /slack/events', {});
  }

  return app;
}
