// Every route's schemas, keyed 'METHOD /path'. `request` is the body, or the query for a GET; path parameters
// are not part of it. Web imports this file, so it must stay free of server code.
// Every response object is closed: a field that is not listed cannot be sent out. No response carries a credential
// (a connector config holds only references to them, see configs.ts), and no admin route carries a stored metric
// value except the preview.
import { z } from 'zod';
import type { AskReply, ChartSpec } from './ask.ts';
import { metricConfig, templateConfig } from './configs.ts';

const obj = z.strictObject;
const empty = obj({});
const id = z.uuid();
/** For an id in a path: check it before it reaches the database. */
export const pathId = id;
/** Text from a request. Postgres refuses NUL, and half a surrogate pair in jsonb. */
const str = z.string().refine((s) => !s.includes('\0') && s.isWellFormed(), 'Unsupported character');
const time = z.iso.datetime();
const text = z.string();
const name = str.trim().min(1).max(200);
const email = str.trim().toLowerCase().pipe(z.email().max(254));
const password = z.string().min(12).max(200); // where one is set (R23)
const givenPassword = z.string().min(1).max(200); // where an existing one is typed
const token = str.min(1).max(200);
const timeZone = str.min(1).max(100);
const digestTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const level = z.literal([1, 2, 3]);
const grain = z.enum(['instant', 'day', 'week']);
const rollup = z.enum(['avg', 'sum', 'last', 'max']);
const unit = z.string().regex(/^(count|percent|ms|seconds|days|currency:[A-Z]{3})$/);
const synonyms = z.array(str.trim().min(1).max(100)).max(50);
const description = str.max(2000);
const credentials = z.record(z.string(), z.string().max(20_000)); // requests only
const page = obj({ before: time.optional(), limit: z.coerce.number().int().min(1).max(200).optional() });
const thirdParty = z.looseObject({ code: str.optional(), state: str.optional(), error: str.optional() });

/** The body of every error response. */
export const apiError = obj({
  error: z.enum(['invalid', 'unauthenticated', 'forbidden', 'not_found', 'conflict', 'last_admin', 'rate_limited', 'internal']),
  message: text.optional(), // safe to show
});

/** Everything the audit log records (R58). `detail.name` holds the thing's name at the time, for the Audit screen. */
export const auditAction = z.enum([
  'org.create',
  'person.invite', 'person.join', 'person.remove', 'invite.cancel', 'admin.add', 'admin.remove',
  'group.create', 'group.update', 'group.delete',
  'grant.add', 'grant.remove',
  'label.create', 'label.update', 'label.delete',
  'connection.create', 'connection.update', 'connection.remove',
  'metric.create', 'metric.update', 'metric.archive', 'metric.preview',
  'slack.install', 'slack.uninstall',
  'settings.update',
]);

export const periodName = z.enum([
  'last-24h', 'today', 'yesterday', 'last-7d', 'last-30d', 'this-week', 'last-week', 'month-to-date', 'last-month',
]);

export const metricSummary = obj({ id, slug: text, name: text, unit, grain, rollup, timeZone });

const label = obj({ id, name: text, restricted: z.boolean() });
const personRef = obj({ id, name: text.nullable(), email: text });
const person = obj({
  id,
  email: text,
  name: text.nullable(),
  status: z.enum(['invited', 'active', 'removed']),
  isAdmin: z.boolean(),
  groupIds: z.array(id),
});
const group = obj({ id, name: text, memberIds: z.array(id) });
const who = z.discriminatedUnion('kind', [
  obj({ kind: z.literal('person'), personId: id }),
  obj({ kind: z.literal('group'), groupId: id }),
  obj({ kind: z.literal('everyone') }),
]);
const what = z.union([obj({ metricId: id }), obj({ labelId: id })]);
const grant = obj({ id, who, what, level, grantedBy: id, createdAt: time });
const access = obj({
  metrics: z.array(
    obj({
      metricId: id,
      name: text,
      level,
      reasons: z.array(obj({ via: text, level, grantedBy: text.nullable(), grantedAt: time })),
    }),
  ),
});

const connection = obj({
  id,
  kind: text,
  name: text,
  status: z.enum(['untested', 'connected', 'failing', 'removed']),
  statusReason: text.nullable(),
  createdAt: time,
  fields: z.array(obj({ key: text, masked: z.literal('••••') })), // the stored secret fields (R21)
});
const failure = obj({ ok: z.literal(false), reason: text });

const minutes = z.number().int().max(525_600); // a year (R109)
const threshold = {
  kind: z.literal('threshold'),
  op: z.enum(['>', '<', '>=', '<=']),
  threshold: z.number(),
  forMinutes: minutes.min(0),
};
const stale = { kind: z.literal('stale'), staleMinutes: minutes.min(1) };
const ruleInput = z.discriminatedUnion('kind', [obj(threshold), obj(stale)]);
const newRule = z.discriminatedUnion('kind', [
  obj({ ...threshold, personal: z.boolean() }),
  obj({ ...stale, personal: z.boolean() }),
]);
// Without the limit: one saved before there was one is still shown.
const rule = z.discriminatedUnion('kind', [
  obj({ ...threshold, forMinutes: z.number().int(), id, personal: z.boolean() }),
  obj({ ...stale, staleMinutes: z.number().int(), id, personal: z.boolean() }),
]);

// A link is shown to every viewer, so a pasted API address must not carry its key along (R34). Whole names only,
// so that dashboard links keep working.
const KEY_IN_LINK =
  /^(api[-_]?key|application[-_]?key|access[-_]?token|auth[-_]?token|auth|token|client[-_]?secret|secret|password|pwd|sig|signature|x-amz-signature)$/i;
function plainLink(text: string) {
  if (text.includes('\0') || !URL.canParse(text)) return false;
  const u = new URL(text);
  const fragment = new URLSearchParams(u.hash.slice(1).replaceAll('?', '&'));
  return !u.username && !u.password && ![...u.searchParams.keys(), ...fragment.keys()].some((k) => KEY_IN_LINK.test(k));
}
// A default rule in a metric PATCH.
const ruleChange = z.discriminatedUnion('kind', [
  obj({ ...threshold, id: id.optional() }),
  obj({ ...stale, id: id.optional() }),
]);

const adminMetric = obj({
  ...metricSummary.shape,
  description,
  settleMinutes: z.number().int(),
  synonyms,
  sourceUrl: text.nullable(),
  archivedAt: time.nullable(),
  labels: z.array(label),
  rules: z.array(rule),
  connectionId: id.nullable(),
  cadenceSeconds: z.number().int().nullable(),
  lastSuccessAt: time.nullable(),
  lastError: text.nullable(),
  pausedReason: text.nullable(),
  ownerIds: z.array(id),
  hasOwner: z.boolean(), // also through a group or label (R98)
  config: metricConfig.nullable(), // null without a source
});
const metricInput = obj({
  name,
  description: description.optional(),
  unit,
  grain,
  rollup,
  timeZone: timeZone.optional(),
  settleMinutes: z.number().int().min(0).optional(),
  synonyms: synonyms.optional(),
  sourceUrl: z.url({ protocol: /^https?$/ }).refine(plainLink, 'A link without a user, password or key').nullable().optional(),
  labelIds: z.array(id).optional(),
  connectionId: id,
  config: metricConfig,
  cadenceSeconds: z.number().int().min(60),
  // People holding a direct personal Own grant on this metric, never those who own it through a group or label (R35).
  // A grant an admin gives themselves is audited with detail `self_grant: true`.
  ownerIds: z.array(id).optional(),
  rules: z.array(ruleInput).optional(), // the metric's default rules
});

const listedMetric = obj({
  ...metricSummary.shape,
  description,
  level,
  followed: z.boolean(),
  labels: z.array(obj({ id, name: text })),
});
const current = {
  periodLabel: text, // what value and deltaPct cover
  value: z.number().nullable(),
  deltaPct: z.number().nullable(), // a percent: 50 means 50%. formatValue(x, 'percent') takes 0.5, so divide by 100
  lastSuccessAt: time.nullable(),
  pausedReason: text.nullable(),
};
const alert = obj({
  id,
  metricId: id,
  metricName: text,
  kind: z.enum(['threshold', 'stale']),
  state: z.enum(['firing', 'resolved']),
  firedAt: time,
  resolvedAt: time.nullable(),
  value: z.number().nullable(),
  unit: text, // the metric's
  // The condition it fired on (R90): a threshold alert has op and threshold, a stale one staleMinutes.
  op: z.enum(['>', '<', '>=', '<=']).nullable(),
  threshold: z.number().nullable(),
  staleMinutes: z.number().int().nullable(),
});

const chart: z.ZodType<ChartSpec> = obj({
  kind: z.enum(['line', 'bar', 'histogram']),
  title: text,
  unit: text,
  series: z.array(obj({ label: text, points: z.array(obj({ x: text, y: z.number() })) })),
});
const askReply: z.ZodType<AskReply> = z.discriminatedUnion('kind', [
  obj({ kind: z.literal('answer'), text, chart: chart.optional(), metricIds: z.array(id) }),
  obj({ kind: z.literal('clarify'), text, options: z.array(obj({ metricId: id, label: text })) }),
  obj({ kind: z.literal('refused'), text }),
]);

/** The start of the tool's own reply, secrets masked, so an admin can find the path to the number (R63). */
const sample = z.string().max(4000).nullable();

const route = <Q extends z.ZodType, R extends z.ZodType>(request: Q, response: R) => ({ request, response });

export const api = {
  // Access
  'POST /auth/signup': route(obj({ email, name, password }), empty),
  // The link alone is not enough: somebody else may have chosen the password (R52).
  'POST /auth/verify': route(obj({ token, password: givenPassword }), empty),
  // For the page that accepts an invitation. not_found when unknown, expired or used (R59).
  'POST /auth/invite': route(obj({ token }), obj({ orgName: text, email: text })),
  'GET /auth/options': route(empty, obj({ google: z.boolean() })), // is Google sign-in set up?
  'POST /auth/login': route(obj({ email, password: givenPassword }), empty),
  'POST /auth/logout': route(empty, empty),
  'POST /auth/forgot': route(obj({ email }), empty),
  'POST /auth/reset': route(obj({ token, password }), empty),
  'POST /auth/accept-invite': route(obj({ token, name: name.optional(), password: password.optional() }), empty),
  'POST /auth/switch-org': route(obj({ orgId: id }), empty),
  // No invitation token here: it would reach logs. Web keeps it and accepts the invite after sign-in (R42).
  'GET /auth/google': route(empty, empty), // redirects
  'GET /auth/google/callback': route(thirdParty, empty), // redirects
  'POST /api/orgs': route(obj({ name, timeZone: timeZone.optional() }), obj({ orgId: id })),
  'GET /api/me': route(
    empty,
    obj({
      email: text,
      name: text,
      person: obj({ id, orgId: id, isAdmin: z.boolean(), timeZone, digestTime }).nullable(),
      orgs: z.array(obj({ id, name: text })),
      slackLinked: z.boolean(),
    }),
  ),
  'PATCH /api/me/settings': route(
    obj({ timeZone: timeZone.optional(), digestTime: digestTime.optional() }),
    obj({ timeZone, digestTime }),
  ),
  'GET /api/me/access': route(empty, access),
  'GET /api/admin/people/:id/access': route(empty, access),
  'GET /api/admin/people': route(empty, obj({ people: z.array(person) })),
  // An invited email gets a new invitation and the old link stops working; an active person is a conflict.
  'POST /api/admin/people': route(obj({ email, isAdmin: z.boolean().optional() }), obj({ person })),
  'PATCH /api/admin/people/:id': route(obj({ isAdmin: z.boolean() }), obj({ person })),
  /** `invited`: only while the person has not joined, or 409. */
  'DELETE /api/admin/people/:id': route(obj({ invited: z.literal(true).optional() }), empty),
  'GET /api/admin/groups': route(empty, obj({ groups: z.array(group) })),
  'POST /api/admin/groups': route(obj({ name }), obj({ group })),
  'PATCH /api/admin/groups/:id': route(obj({ name: name.optional(), memberIds: z.array(id).optional() }), obj({ group })),
  'DELETE /api/admin/groups/:id': route(empty, empty),
  'GET /api/admin/grants': route(empty, obj({ grants: z.array(grant) })),
  'POST /api/admin/grants': route(obj({ who, what, level }), obj({ grant })),
  'DELETE /api/admin/grants/:id': route(empty, empty),
  'GET /api/admin/labels': route(empty, obj({ labels: z.array(label) })),
  'POST /api/admin/labels': route(obj({ name, restricted: z.boolean() }), obj({ label })),
  'PATCH /api/admin/labels/:id': route(obj({ name: name.optional(), restricted: z.boolean().optional() }), obj({ label })),
  'DELETE /api/admin/labels/:id': route(empty, empty),
  // `cursor` is the last answer's nextCursor, opaque to Web. It holds the entry's time at the database's full
  // precision and its id, since two entries can share their time.
  'GET /api/admin/audit': route(
    obj({ cursor: str.max(200).optional(), limit: page.shape.limit, action: auditAction.optional() }),
    obj({
      nextCursor: text.nullable(), // null on the last page
      // detail is the stored JSON as text.
      entries: z.array(obj({ id, actorId: id.nullable(), actorName: text.nullable(), action: auditAction, target: text, detail: text, at: time })),
    }),
  ),
  // An empty request reads the current settings.
  'PATCH /api/admin/settings': route(
    obj({ aiEnabled: z.boolean().optional(), aiMonthlyCapUsd: z.number().min(0).optional() }),
    obj({ aiEnabled: z.boolean(), aiMonthlyCapUsd: z.number() }),
  ),

  // Connectors
  'GET /api/admin/connectors': route(
    empty,
    obj({
      connectors: z.array(
        obj({
          kind: text,
          displayName: text,
          credentialFields: z.array(obj({ key: text, label: text, secret: z.boolean(), multiline: z.boolean().optional() })),
          grains: z.array(grain), // those its metrics can have (R93)
          metricTemplates: z.array(
            obj({
              id: text,
              name: text,
              description: text,
              unit,
              grain,
              rollup,
              cadenceSeconds: z.number().int(),
              settleMinutes: z.number().int(),
              config: templateConfig,
            }),
          ),
        }),
      ),
    }),
  ),
  'GET /api/admin/connections': route(empty, obj({ connections: z.array(connection) })),
  'POST /api/admin/connections': route(obj({ kind: name, name, credentials }), obj({ connection })),
  'PATCH /api/admin/connections/:id': route(
    obj({ name: name.optional(), credentials: credentials.optional() }),
    obj({ connection }),
  ),
  'DELETE /api/admin/connections/:id': route(empty, empty),
  'POST /api/admin/connections/:id/test': route(empty, z.discriminatedUnion('ok', [obj({ ok: z.literal(true) }), failure])),
  'POST /api/admin/preview': route(
    obj({ connectionId: id, config: metricConfig, grain, rollup, timeZone: timeZone.optional() }),
    z.discriminatedUnion('ok', [
      obj({ ok: z.literal(true), points: z.array(obj({ ts: time, value: z.number() })), sample }),
      obj({ ...failure.shape, sample }),
    ]),
  ),
  'GET /api/admin/metrics': route(empty, obj({ metrics: z.array(adminMetric) })),
  // requestId: the same for each try of one form, so that a try after a lost answer adds no second metric (conflict).
  'POST /api/admin/metrics': route(obj({ ...metricInput.shape, requestId: id.optional() }), obj({ metric: adminMetric })),
  // A field left out changes nothing. ownerIds: adds and removes direct personal Own grants to match, and touches no
  // group or label grant. rules: one with an id is updated in place and keeps its alerts, one without is created, and
  // existing default rules left out are deleted. An id that is not a default rule of this metric is not_found.
  // Send back each rule's id from the response, without its `personal`.
  'PATCH /api/admin/metrics/:id': route(
    obj({ ...metricInput.partial().shape, rules: z.array(ruleChange).optional() }),
    obj({ metric: adminMetric }),
  ),
  // Archives: sets archived_at and the source's next_run_at to null. Data stays; access ends for everyone (R39).
  'DELETE /api/admin/metrics/:id': route(empty, empty),

  // Pipeline
  'GET /api/home': route(
    empty,
    obj({
      alerts: z.array(alert),
      metrics: z.array(obj({ ...listedMetric.shape, ...current, spark: z.array(z.number()) })),
    }),
  ),
  'GET /api/metrics': route(obj({ q: str.max(200).optional(), labelId: id.optional() }), obj({ metrics: z.array(listedMetric) })),
  'GET /api/metrics/:id': route(
    empty,
    obj({
      metric: obj({ ...listedMetric.shape, ...current, synonyms, sourceUrl: text.nullable() }),
      owners: z.array(personRef),
      followers: z.array(personRef).nullable(), // owners only
      alerts: z.array(alert),
    }),
  ),
  'GET /api/metrics/:id/series': route(
    obj({ period: periodName.default('last-7d'), granularity: z.enum(['raw', 'hour', 'day']).default('day') }),
    obj({ period: obj({ from: time, to: time, label: text }), points: z.array(obj({ ts: time, value: z.number(), early: z.boolean() })) }),
  ),
  'PUT /api/metrics/:id/follow': route(empty, empty),
  'DELETE /api/metrics/:id/follow': route(empty, empty),
  'GET /api/metrics/:id/rules': route(empty, obj({ rules: z.array(rule) })),
  'POST /api/metrics/:id/rules': route(newRule, obj({ rule })),
  'PATCH /api/metrics/:id/rules/:ruleId': route(ruleInput, obj({ rule })),
  'DELETE /api/metrics/:id/rules/:ruleId': route(empty, empty),
  'PATCH /api/metrics/:id': route(
    obj({ description: description.optional(), synonyms: synonyms.optional() }),
    obj({ description, synonyms }),
  ),
  'GET /api/metrics/:id/owner-candidates': route(empty, obj({ people: z.array(personRef) })), // level 3 only (R25)
  'PUT /api/metrics/:id/owners/:personId': route(empty, empty),
  'DELETE /api/metrics/:id/owners/:personId': route(empty, empty),

  // Slack. Its own payloads carry many more fields than we read.
  'GET /slack/install': route(empty, empty), // redirects
  'GET /slack/oauth': route(thirdParty, empty),
  'POST /slack/events': route(z.looseObject({ type: text }), obj({ challenge: text.optional() })),
  'POST /slack/commands': route(
    z.looseObject({ team_id: str, user_id: str, text: str }),
    obj({ response_type: z.literal('ephemeral').optional(), text: text.optional() }),
  ),
  'POST /slack/interactions': route(z.looseObject({ payload: text }), empty),
  'GET /api/admin/slack': route(
    empty,
    obj({
      configured: z.boolean(), // is there a Slack app to install?
      workspaces: z.array(obj({ id, teamId: text, name: text.nullable(), installedBy: text, createdAt: time, removedAt: time.nullable() })),
    }),
  ),

  // Ask
  'POST /api/ask': route(obj({ question: str.trim().min(1).max(500), metricId: id.optional() }), askReply),
  'GET /api/admin/ask-log': route(
    page,
    obj({
      entries: z.array(
        obj({
          id,
          personId: id,
          surface: z.enum(['web', 'slack_dm', 'slack_channel', 'slash']),
          question: text,
          metricIds: z.array(id).nullable(),
          reply: text.nullable(), // null when hidden from this admin, or not finished (R9)
          replyHidden: z.boolean(),
          fallbackUsed: z.boolean(),
          costUsd: z.number(),
          at: time,
        }),
      ),
    }),
  ),
};
