# Pulse PoC: rulings in force

Decisions made while building Wave 0, where the [plan](2026-12-22-pulse-poc.md) was silent or wrong. Where the plan and a
ruling differ, the ruling holds. The numbers are the original ones, so code comments that cite them still resolve. Where a
later ruling changed an earlier one, only the current rule is written here.

## Repository and tooling

- **R6.** If a dependency version named in a task does not exist on npm, use the current stable major and report it.
- **R38.** Tests and their hooks time out after 120 seconds. The local Compose Postgres runs with `fsync=off` and
  `max_connections=500`, so that several agents can run the suite at once. It holds throwaway development data only; never
  use these settings on a deployed database.
- **R40.** This file is the committed record of the rulings. Plan rule 2 gives it to every agent.

## Database: roles, rights and migrations

- **R1.** `db/migrations/0000_roles.sql` creates the roles `pulse_app`, `pulse_user`, `pulse_org` and `pulse_platform`.
  Roles belong to the whole cluster, so this is safe to repeat and to run from several new databases at once. No
  production password is in a migration.
- **R13.** Migrations work when the owner is not a superuser (managed Azure Postgres): an owner with only `LOGIN`,
  `CREATEROLE` and `CREATEDB`.
- **R2, R11, R44.** `pulse_platform` reads and writes `accounts`, `account_tokens` and `sessions`, and may select, insert
  and delete `auth_attempts`. Elsewhere it reads only what routes work: ids, organization ids, due times, statuses, the
  Slack team id; on `persons` also `account_id`, `email`, the invite token hash and expiry, `time_zone` and
  `digest_time`; on `outbox` also `claimed_at` and `attempts`. It never reads a metric name or value.
- **R11.** Pausing a source sets `next_run_at` to null.
- **R18.** Row security does not protect against SQL injection, because all requests share one login. SQL text is always a
  constant and every value is a bound parameter. The audit actor always comes from the signed-in person, never from the
  request.
- **R45.** The database layer returns `numeric` as a number and `date` as its text (`YYYY-MM-DD`). A `time` column comes
  back with seconds: `hhmm()` from `src/lib/db.ts` turns it into `HH:MM`.

## People, organizations and access

- **R3.** `app.create_org(name, account, time zone)` returns the new person's id. It is callable by `pulse_platform` only, and in one
  transaction creates the organization, its settings row, the active admin and an audit row. It refuses an account whose
  email is not verified.
- **R4.** `app.access` and the functions built on it return rows only when the person belongs to the current organization.
- **R5.** `audit()` takes the organization from the transaction. Callers never pass it.
- **R10.** Personal rules and their alerts are visible only to their person; `app.admin_metrics()` lists default rules
  only. A label still attached to a metric cannot be deleted; detach it first.
- **R12.** `persons.name` is nullable, copied from the account by `app.create_org` and when an invitation is accepted.
  Screens show the email when it is null.
- **R14.** To show a metric's owners, check the viewer's level, then call `app.metric_owners` in `asOrg`.
- **R15.** When a person becomes `removed`, the database deletes their grants, group memberships, subscriptions and
  personal rules, clears any invite token and drops admin. Inviting them again starts from nothing.
- **R16.** The database refuses any change (demote, remove, delete) that would leave an organization without an active
  admin, also when two happen at once.
- **R31.** `POST /api/admin/people` for an already invited email sends a new invitation and the old link stops working; for
  an active person it is a conflict.
- **R39.** Deleting a metric archives it: `archived_at` is set and its source's `next_run_at` becomes null. `app.access`
  leaves archived metrics out for everyone, so level, values, search, owners and Ask all follow; an admin therefore no
  longer sees old Ask replies that used it. `app.admin_metrics()` still lists it. Datapoints are kept.
- **R47.** A Slack workspace is unique only among installs that are not removed, so look it up by team id with
  `removed_at IS NULL`. Uninstalling deletes that install's identities.

## Rate limits, sign-in and origin

- **R7.** Dev-only behaviour (`PULSE_DEV_LOGIN`, `PULSE_ALLOW_PRIVATE_HOSTS`, the logging mailer) works only when
  `NODE_ENV` is exactly `development` or `test`. Unset or anything else counts as production.
- **R23.** A password needs at least 12 characters where one is set (sign-up, reset, accepting an invitation). Sign-in only
  requires a non-empty one.
- **R42.** `GET /auth/google` takes no invitation token. Web keeps the token and calls `POST /auth/accept-invite` after
  sign-in.
- **R44.** Attempts are counted in `auth_attempts` (`kind`, `key_hash`, `created_at`; no `org_id`). The key is a hash,
  never the plain email or address.
- **R51.** Accepting an invitation as an unverified account first clears that account's old password and sessions, as
  Google sign-in does, so nobody can plant an account in advance.
- **R52.** Opening a verification link also asks for the password chosen at sign-up, so a person who clicks a link they
  did not ask for cannot activate a password that somebody else planted.
- **R53.** A failed sign-in commits its row in `auth_attempts` before the 401 is thrown; throwing inside `asPlatform`
  would roll it back. `requirePerson` checks that the person is active on every request.
- **R49.** `requirePerson` and `requireAccount` check the request origin; Access also checks it on its own public `POST`
  routes.

## Shared contracts and server behaviour

- **R20, R28.** `AppDeps` is in `src/contracts/deps.ts`. It carries `db`, `env`, `mailer` and what crosses agents:
  `session`, `fetchSource`, `messenger`, `ask`, `renderPng`. Until Wave 2, `main.ts` passes stubs that throw
  `not built yet`. A client only one agent uses stays in that agent's folder.
- **R27.** `src/contracts/session.ts` defines `PersonVars`, `AccountVars` and `Session { requirePerson, requireAccount }`.
  The middlewares set the variables or answer 401. Access implements them; `tests/helpers/app.ts` has `testApp()` with a
  fake session, so routes can be tested without Access.
- **R20, R30, R48.** Every error body is `{ error: <code> }`, with an optional `message` that is safe to show: `invalid`
  (400), `unauthenticated` (401), `forbidden` (403), `not_found` (404), `conflict` and `last_admin` (409), `rate_limited`
  (429), `internal` (500, always logged). Throw `ApiError`; `NotFound` and `Forbidden` extend it, and the 404 body is the
  same whether a thing is hidden, in another organization or does not exist. Database errors never reach the body.
- **R30, R46.** Validate a query with `parseRequest` and read a JSON body with `parseBody`, never `c.req.json()` alone:
  broken JSON is `invalid` and nothing from the body is logged.
- **R43.** Every JSON route answers through `reply(c, route, data)`, which checks the JSON form of `data` against the
  route's response schema. A mismatch is a logged 500 that names the route and fields, never values.
- **R29, R37.** `src/contracts/paths.ts` holds every Web path and the links used outside Web. Tokens go in the URL
  fragment. A browser flow that ends in a redirect (Google sign-in, Slack install) reports failure as `#error=<code>` on
  the sign-in or tools page. Button values: `open` is an absolute URL, `follow` and `choose_metric` are a metric id.
- **R8.** Log redaction also covers `cookie`.

## Environment

- **R28, R41.** `PULSE_BASE_URL` is the public origin: required and https in production, `http://localhost:5180` (Vite) by
  default in development. `PULSE_SIGNUP_ALLOWLIST` is a list of lowercase emails. The Google, Slack and AI settings are
  each null when wholly unset, and an error naming the missing variable when partly set. Keep `.env.example` in step.
  Task 16 serves `dist/web` in production, with `index.html` for unknown page paths.

## Metrics, periods and queries

- **R17, R19.** Stored time zones must be ones Postgres knows. `canonicalTimeZone` returns the current name for old ones
  that Node and browsers still report, and null for an unknown zone; call it before saving.
- **R22.** A period is resolved in the metric's zone, whatever its grain, so that everybody and every path (Home, digest,
  Ask, Slack, page) gives the same value for the same words. A person's own zone decides only when their digest arrives and
  how a moment is written. When the two zones differ, an answer about a named day says the zone.
- **R26.** `same-day-last-month` keeps the length of `last-7d`, `last-30d`, `this-week` and `last-week`: the end moves back
  a month and the wall-clock length stays.
- **R62.** `today` and `last-24h` compared with a month earlier end at the same time of day, on the month's last day when
  it is shorter, and keep their length.
- **R31.** `MetricSummary` has `id, slug, name, description, synonyms, unit, grain, rollup, timeZone`; `getMetric` returns
  one, or null when not visible.
- **R33.** Query functions return nothing in `asOrg`, and null for an id that is not a uuid (`pathId` checks one in a
  route). Text with a NUL character is refused. Home and the metric page say which period a value covers (`periodLabel`).
  One transaction is one connection: do not run queries on it in parallel.
- **R48.** `deltaPct` is a percent (50 means 50%), while `formatValue(x, 'percent')` takes a fraction.

## API shapes, configs and secrets

- **R21.** A connection response lists its secret fields as `{ key, masked: '••••' }`.
- **R24.** `src/contracts/configs.ts` holds the closed schemas for the `ga4` and `generic` credentials and metric config.
  Admin metric responses and templates carry `config` (partial for templates).
- **R32, R36.** In a generic config, a header, query parameter or body key whose name suggests a secret must hold exactly
  one `{{secret:name}}` reference, after an optional scheme (`Bearer`, `Basic`, `Token`, `ApiKey`, `GenieKey`,
  `Token token=`), and nothing else. Secret-looking names contain `auth` (not the word author), `cookie`, `key`, `token`,
  `secret`, `credential`, `passw` or `pwd`, or are exactly `sig`, `signature` or `code` (with or without `X-`). A header
  value starting `Bearer` or `Basic` must be such a reference too. URLs are http or https without a user or password. A
  body is JSON, is stored re-serialised, and is refused if it holds an unsafe integer or nests more than 64 deep.
- **R32, R34, R50.** A metric's `sourceUrl` has no user or password, and no query or fragment parameter named
  `api_key`, `application_key`, `access_token`, `auth_token`, `auth`, `token`, `client_secret`, `secret`, `password`,
  `pwd`, `sig`, `signature` or `X-Amz-Signature`.
- **R25.** `GET /api/metrics/:id/owner-candidates` (Pipeline, level 3 only): active people who do not own the metric yet.
- **R31, R35.** Admin metric responses carry `ownerIds`; `GET /api/me` carries `slackLinked`. In the admin metric `PATCH`,
  a field left out changes nothing. `ownerIds` means only people holding a direct personal Own grant on the metric: the
  patch adds and removes those, never label or group grants; an admin adding themselves is audited with
  `self_grant: true`. A rule with an `id` is updated in place and keeps its alerts, one without is created, existing
  default rules left out are deleted, and an `id` that is not a default rule of this metric is `not_found`.
- **R9.** `ask_log.metric_ids` is null until an answer is complete and is the only thing that decides whether an admin may
  see the reply: hidden when null or when any id is not visible to that admin. An empty array may be shown.
- **R33, R37.** The audit page takes an opaque `cursor`, holding the entry's time at full database precision and its id,
  and an `action` filter.

## Carried to Wave 1 tasks

**All agents**
- Pass `deps.session.requirePerson` or `requireAccount` on each route. A `Hono` app typed with their variables is not
  assignable to the `Hono` that `routes()` returns.

**Access (Tasks 4 and 5)**
- Re-inviting a removed person: set the status first, then add groups and grants.
- Hand over admin by promoting, then demoting, or in one `UPDATE`.
- Removing a person must also end that organization's sessions.
- An identical grant raises a unique violation (23505): answer with a friendly conflict.
- Copy the account's name when an invitation is accepted.
- Accept an invitation by token and status in one `UPDATE`, never by id.
- The API shape of `reasons` wins over any `string[]` form.
- Test the invitation resend rule (R31) with the route.
- Making a label unrestricted revives its older group grants: the screen must warn (also Task 15).

**Connectors (Tasks 6 and 7)**
- `lastError`, `statusReason` and a preview's `reason` never contain response bodies.
- **R63.** A preview through the generic connector also returns `sample`: at most the first 4,000 characters of the
  tool's reply, with every secret masked. It is null for other connectors and when no reply came. It is never stored,
  logged or audited.
- Warn before a restricted label is detached from a metric (also Tasks 5 and 15).

**Pipeline (Tasks 8 and 9)**
- `render` reads `last_error` in `asOrg`, after checking the recipient's level.

**Web (Tasks 14 and 15)**
- Special-case the `generic` connector: its secret names are free-form, so it has no fixed credential fields.

- **R54 (Slack).** Reinstalling in the same organization updates the existing install. Only a workspace that is installed
  for another organization is reported as linked elsewhere.
- **R58 (all).** Audit actions come only from `auditAction` in `src/contracts/api.ts`. `detail.name` holds the name of the
  person, group, label, metric or connection at the time; a grant also stores who got it, on what and the level.
  The actor is null only for something done outside Pulse, such as an uninstall inside Slack, with `detail.source`.
- **R59 (Access).** `POST /auth/invite` returns the organization's name and the invited email for a valid token, and
  not_found otherwise. `GET /auth/options` says whether Google sign-in is set up. Signing up again with an unconfirmed
  email replaces its name and password and sends a new link; the old link stops working.
- **R69 (Access).** Mails that anyone can trigger are limited to 5 an hour per email for sign-up and 5 for a forgotten
  password, counted apart, and 20 an hour per caller's address for both together; tries with a link's token (confirm, reset,
  accept) to 30 per 15 minutes per caller's address, checked before any hashing; a try that succeeds is not counted, nor is
  one refused for its password's strength; invitations to 5 a day per invited email and organization, and 200 a day per
  organization. Past a mail limit the public routes answer as usual and send nothing; past the limit on tries they
  answer `rate_limited`; the admin route answers `rate_limited`.
  Sign-in keeps its own share of the password-hash queue, so sign-ups cannot block it. Attempt rows older than a day are
  deleted.
- **R82 (Access).** Google sign-in is linked to an existing confirmed account only when Google is the authority for the
  address: it ends in `@gmail.com`, or the `hd` claim is set. Otherwise the answer is `conflict`, and the person signs in
  with the password. A password reset also removes the linked Google identity. An address that is not plain ASCII is
  refused.
- **R83 (Access).** Wrong passwords are limited to 10 per 15 minutes for an email and caller's address together, and 100
  per 15 minutes for an email alone, next to the limit per address; a completed reset clears the email's counts. A port
  in the caller's address is ignored, and an IPv6 caller counts by its /64. A sign-in that was never checked counts as nothing.
- **R84 (Access).** A new password is refused when it is on a bundled public list of common passwords, or is a common word
  with only digits and symbols added; the common words are the 5,000 most frequent letters-only entries of the same source,
  4 letters or longer. Entries that hold an `@` are left out of both. Usual
  look-alikes count as their letter (`P4ssw0rd`, `@dmin`), and a password needs at least 5 different characters. The
  refusal says what to do: use three or more unrelated words. The list's licence must allow a public repository and is kept next to it.
- **R70 (all).** Migrations are edited in place until the first deployment; after that, only new files.
- **R60 (Access, Task 17).** The caller's address is the socket's, or, with `env.proxyHops` = n above 0, the nth entry from
  the right of `X-Forwarded-For`. Azure needs it set, or everyone would share one sign-in limit.
- **R61 (Slack).** An install stores the workspace's name; `GET /api/admin/slack` returns it, and whether a Slack app is set up.
- **R57 (Connectors, Pipeline).** `FetchSource` throws `SourceError` (`src/contracts/connector.ts`) when the reason may be
  shown. Pipeline stores that `reason` in `last_error`; for any other error it stores `Fetch failed` and logs the error.
  The route that creates or edits a rule refuses `for_minutes` on day and week metrics.
- **R66 (Pipeline).** A day or week value is judged only when it was read after its period had ended and settled.
  `datapoints.created_at` holds when the value was last read, and is set again on every write. A personal rule fires, and
  opens an alert, only while its person has level 2 or more.
- **R67 (Connectors).** A generic metric with day or week grain needs a `timestampPath`; without one the edit, create and
  preview answer `invalid`. A number that is just the current state, such as MRR, is an `instant` metric read once a day.
- **R68 (Pipeline, Task 16).** The worker starts the fetch tick without waiting for it, so a hanging tool never delays
  alerts, digests or other fetches; on shutdown it waits for running fetches to end. A failing source waits longer after
  each failure, counted from when the fetch ended.
- **R73 (Pipeline).** For a day or week metric every fetch window starts at the usual point or at now minus two periods,
  the settle time and one day, whichever is earlier, so the last settled period is always read again. This may pass the
  7-day cap. A `for_minutes` run ends at a silence longer than 3 times the cadence or 3 times the usual spacing of the
  metric's recent points, whichever is longer.
- **R87 (Pipeline).** A rate limit is not a failed attempt: the message keeps its attempts, and everything that waits for
  the same organization waits until `retryAfter`. Alerts and "resolved" messages go before digests; `pulse_platform` may
  read `outbox.kind` for that. A digest more than 6 hours old is skipped. Finished outbox rows are deleted after 90 days,
  except those of a firing alert.
- **R88 (Pipeline).** Days on Home, in digests and on the metric page are days in the metric's zone, and a value that has not
  settled is marked `early figure` everywhere.
- **R90 (Pipeline).** An alert keeps the condition it fired on (`op`, `threshold`, `stale_minutes`, copied to `alerts`), and
  its messages, Home and the metric page say it: `MRR is $600, below $1,000`.
- **R95 (Task 16).** An instant metric keeps its points when its zone changes, so its daily totals are rebuilt from the raw
  values, except for the two oldest days with raw values and anything older. `rebuildRollups` moves to `src/metrics` and
  Connectors' metric PATCH calls it in that case only.
- **R91 (all).** `src/metrics/query.ts` has `summarizeMany`, one query for many metrics and periods, with exactly the values
  of `summarize`. Pipeline adds it.
- **R74 (Connectors).** A connector is told the metric's zone: `window.timeZone`, for `fetch` and for the preview, whose
  request takes an optional `timeZone`. A date or time without an offset is read in that zone. A whole number is read as
  Unix time, in seconds or milliseconds. A day or week metric on a connector that cannot tell its own zone needs a
  `timeZone`; without one the answer is `invalid`, never a silent UTC.
- **R92 (Connectors).** A connector that knows its own zone decides the metric's zone. When a fetch finds that the source's
  zone is no longer the metric's, it stores nothing and fails with a reason that names both zones and says that the
  metric's zone must be changed.
- **R94 (Connectors).** A changed zone starts a day or week metric's history again: in one transaction its points, daily
  totals and open alerts go, and the next fetch reads the last days in the new zone. It happens only when the request
  names the new `timeZone`; a save that would need it without naming it (another connection, a changed property) answers
  `invalid` and says so, and a rename never does it. Web asks for confirmation first. Moving old points was tried and
  dropped: four review rounds each found days doubled or lost. A save that changes the configuration, connection, grain or
  zone first ends the running fetch's lease, before it locks anything else, so that a late result is dropped.
- **R93 (Connectors).** A connector may list the grains it supports; others are `invalid`. Google Analytics supports `day` only.
- **R75 (Connectors).** `createFetchSource` moves the window's start back to the start of its local week, day or, for an
  instant metric, hour, so that a tool that groups by period never replaces a full count with part of one. The preview
  of a day or week metric starts with the last full period.
- **R76 (Connectors).** Work on a reply never blocks the server: linear in its size, with a limit on path steps and on
  values, and a readable reason past a limit.
- **R85 (Connectors).** A generic connection holds at most 10 secrets, together at most 32 KB.
- **R77 (Connectors).** Changing a metric to day or week sets `for_minutes` to 0 on people's personal rules, in the same
  transaction and without telling the admin that any exist. Default rules in the request are still refused (R57).
- **R64 (Ask).** The number guard exempts no metric name. A name that holds a digit, a number word or a percent sign, such
  as `p95 latency`, reaches a reply only through a reference that the server fills in. This replaces the plan's rule that
  visible names are removed before the check.
- **R65 (Ask).** A call to the model is never retried automatically. A call that fails or times out is booked against the
  monthly limit at its highest possible cost, since the provider may still bill it.
- **R71 (Ask).** An exact command never calls the model, whether AI is on or off. It counts towards the hourly limit, and
  still answers once the organization's monthly cap is reached. The highest possible cost of each model call is booked
  before the call, under a lock per organization, and corrected to the real cost afterwards; a process that dies
  mid-call leaves the booking in place.
- **R78 (Ask).** A model's draft is sent only when it refers to the metric's name, its period, and at least one value or
  a chart; otherwise the template answers. When the question asks for a period Pulse does not have, the reply says so and
  names the periods it has, and never answers for another one. When several visible metrics share the name in an exact
  command, the reply asks which one; equal labels carry the slug. Once a question is understood, a failing model gives
  the template answer, not `AI is off`.
- **R86 (Ask).** A draft is refused when its own text holds a web address or a bare domain. The value of a single point
  counts only together with a reference to that point's time. Unless a draft cites exactly one value, and that
  value is the plain value of the asked period, the server adds its own line per metric below it, built like the template
  answer, so that a swapped, highest or earlier value shows for what it is.
  The prompt forbids giving causes; words cannot be checked, which stays a known limit.
- **R89 (Ask).** Two references may stand side by side when the second is a period, or a metric name that does not start
  with a digit; two values never.
- **R79 (Ask).** A request the provider clearly refused (any 4xx status) was not billed, so its booking is released. A
  timeout, a dropped connection or a 5xx stays booked at the highest cost (R65).
- **R80 (Access, Web).** `reasons[].via` is the finished sentence, such as `via Engineering group` or
  `granted by Priya, 12 Dec`. Web shows it as it is.
- **R96 (Access).** A new group or everyone grant on a metric with a restricted label is refused like one on the label
  itself, and the answer names the label; grants made before the restriction stay, without effect, until it is lifted.
  `self_grant` also marks a grant to everyone or to a group the admin is in, and an admin adding themselves to a group
  that has grants. Removing a metric's last Own grant to a person answers 409 `conflict`, as in R81; removing a person never does.
- **R97 (Access).** Access is still decided in `app.access` alone, which takes an optional metric so that a question about one
  metric costs only that metric's grants. `app.metric_owners` stays under 0.2 seconds with 500 people, 5,000 grants and a
  metric owned by a group of 500. An admin change waits at most 3 seconds for the organization's lock and then answers
  `conflict`, "try again". A `group.update` audit entry holds the ids beside the names, and deleting a group or label
  records the grants that go with it. Audit times are when the change was made, not when its request began.
- **R98 (Connectors, Web).** An admin's metric carries `hasOwner`, true when anyone can own it, through a grant of their own,
  a group or a label, as `app.metric_owners` says. Lists ask for all metrics in one query.
- **R99 (all).** A metric that had an owner never loses the last one through a request about owners or grants to people: all
  three routes answer 409 `conflict`. Every route that adds or removes an owner writes the same audit entries, in Access's
  shape.
- **R100 (Slack, Ask).** Access is checked again right before a delayed answer is posted.
- **R101 (Task 16).** The web process needs a real mailer in production and refuses to start without one. The worker sends no
  mail, so it starts without one, and refuses any call to send.
- **R102 (Ask).** An hourly time is written in the person's zone. A chart by the hour names that zone in its title whenever it
  is not the metric's; the metric's own zone is not added.
- **R103 (all).** One organization never holds more than part of the database connections, so that others are still served
  while its requests wait.
- **R104 (Pipeline, Web).** Each point of a series says whether it is still early, so that a chart can mark every unsettled
  day. A firing alert on Home carries the metric's unit. A metric request whose access ends midway answers 404. A duration
  is said in full: 150 minutes is `2 hours 30 minutes`.
- **R105 (Web).** A page that shows numbers reads them again when its tab comes back into view, and every 5 minutes while it
  is in view, without disturbing what someone is typing. Whoever it belongs to is checked each time: when the signed-in
  person or organization is no longer the one the page was loaded for, everything is cleared before anything new is shown.
- **R106 (Web).** A form sends only the fields its user changed, and what it says after a failure names what was saved.
- **R107 (Connectors, Web).** Every metric on a connector that does not know its own zone gets one when it is made, "A moment"
  included, since its days follow it (R22): the form offers the admin's own zone first. The edit screen has the zone too, and
  R94's confirmation. `GET /api/admin/connectors` lists the grains each connector supports.
- **R108 (Web).** Name, unit, source and settings of a metric are not edited; a wrong one is archived and made again. The one
  exception: a metric whose connection was removed can be given another connection of the same kind, so that it runs again.
  A generic connection that has never been tried says `Not tried yet`.
- **R109 (Pipeline).** A rule's minutes are at most one year (525,600). A person may always remove their own alert, whatever
  level they have left.
- **R110 (Web).** An admin form never undoes what another admin changed meanwhile: right before a save that deletes history or
  widens access it reads the current state again, and asks again when the consequences have changed. After each save the form
  holds the saved state. Putting a restricted label on a metric only narrows access, so it needs no question: the form says
  beside the label which groups lose access, and that everyone does.
- **R81 (Pipeline).** A `source_failing` message goes only to people who own the metric when it is sent. Removing the last
  owner answers 409 `conflict`; a person who cannot be made owner answers 404.
- **R55 (Connectors).** An archived metric keeps its slug and labels, and a PATCH never restarts its fetching.
- **R72 (Connectors, GA4).** Zero is a real value, so that an alert fires when sign-ups or clicks stop. A day counts as
  reported when Google shows any event at all for it. On a reported day an event without a row is 0, and a ratio is 0
  when only its numerator is missing; a ratio whose denominator is zero gives no point. A day that is not reported gives
  no point, and neither does a missing row in a report Google marks as thresholded, sampled or with data lost to "(other)". An
  event Google has not seen in the last 365 days is a `SourceError` that names the event and says that a new event can take
  48 hours, so a mistyped name never shows as 0.
- **R56 (Task 17).** `docker-compose.yml` runs Postgres with `fsync=off`, for local development only. Production never uses
  that file for its database.

## Known limits left in place

- An instant metric read in another zone, at the 90-day edge of raw data, can count a rolled-up day whole.
- `deltaPct` can be huge when the comparison value is a floating-point leftover near zero.
- The Ask log page cursor is a time only.
- Secrets in a config are recognised by name: one pasted into a URL path or under an innocent name is not caught.
