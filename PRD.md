# Pulse — metrics routed to the people who own them

PRD · v0.2 · 2026-12-22 · Status: decisions of 2026-12-22 included, approved; the PoC is being built

Working name **Pulse**. Proposed app description: *"Connects the tools each team already uses and pushes every metric to its owners and followers on Slack, with scoped access and on-demand questions."*

---

## 1. Why

Today, getting a number means asking someone. Product waits on the data team for signups; anyone who wants latency asks an engineer to check a dashboard; problems are noticed late because nobody is watching the right number at the right time.

Pulse removes the person in the middle: it connects to the tools teams already use, keeps one agreed definition per metric, and **pushes** each metric to the people who own or follow it, on the cadence they choose. Anyone can also **ask** for a number in Slack. Access is scoped: people only ever see the metrics an admin has granted them.

Pulse is a product sold to organizations. Each customer has its own **organization** in Pulse, with its own people, tools, metrics, access rules and Slack workspaces. Nothing is shared between organizations.

### What success looks like
- Nobody waits on another team to get a number they are allowed to see.
- A metric breaching its rule reaches its owner within minutes, not at the next review.
- Adding a new tool and mapping its first metric takes an admin minutes, with no code.
- A person never sees, receives or is told about a metric they have no access to, whether on the web, in Slack, in alerts, or through the AI.
- No organization ever sees anything belonging to another.

### Non-goals
- **Not a data platform.** No ETL, joins across sources, or heavy transformation. Pulse stores a time series of numbers per metric, as the source tool reports them.
- **Not a dashboard replacement.** Deep analysis stays in Datadog, GA4 and the rest; Pulse links to them.
- **Not a warehouse layer** (approach B, rejected): depending on the data team to centralise everything is the problem being removed.

### Anti-goals (failure even if it "works")
- A restricted number leaks to someone without access, through any path.
- Anything from one organization reaches another.
- Alert fatigue: owners mute Pulse because it pings too often or repeats itself.
- The AI states a number that did not come from stored data.
- Adding a tool still needs an engineer, so tools stop being added.

---

## 2. Users and roles

| Who | Typical metrics | What they do in Pulse |
|---|---|---|
| Tech (eng lead, SRE, on-call) | uptime, p95/p99 latency, error rate, DB CPU/connections, queue depth, deploy frequency | own infra metrics, get alerts, ask "latency last 24h" |
| Product manager | DAU/WAU/MAU, signups, activation, click-through, conversion, retention | daily digest, follow funnels, ask for comparisons |
| Revenue team | MRR, new revenue, churned revenue, failed payments, refunds | daily/weekly digest, restricted visibility |
| Project manager | ticket velocity, throughput, cycle time, open bugs, overdue items | weekly digest, sprint comparisons |
| Anyone | whatever they are granted | follow metrics, set personal alerts, ask in Slack |
| Admin | none by default | set up the organization, invite people, manage groups, connect tools, define metrics, manage labels and grants, read the audit log |

### Accounts and organizations
- **Sign-in:** email and password, or Google. The email address is the username, and it must be verified before the account works.
- **Setting up:** whoever creates the organization becomes its first admin. Admins can name or remove other admins; the last one cannot be removed.
- **Joining:** by an admin's email invitation only. Sharing an email domain with an organization gives no access to it.
- **Groups** (e.g. Engineering, Finance) are created and filled by admins inside Pulse. Changes take effect at once.
- **Leaving:** removing a person ends their sessions, digests, alerts and Slack answers at once. Inviting them again starts from nothing: no grants, groups, subscriptions or personal rules come back.
- One account can belong to several organizations, and works in one at a time.
- Enterprise single sign-on (Entra ID, Okta, SAML) and automatic user provisioning follow in Phase 1.

---

## 3. Access model (IAM)

Access is **deny by default**: a person sees a metric only through a grant.

- **Grant** = *who* × *what* × *level*, always inside one organization.
  - *Who*: a person, a group, or *everyone* (every active person in the organization).
  - *What*: one metric, or a **label** (a named set of metrics, e.g. `company-wide`, `team:engineering`, `restricted:finance`).
  - *Level*, each including the ones before it:
    1. **See** — view the metric and its history, follow it for digests, ask about it.
    2. **Alert** — also create personal rules and alerts on it.
    3. **Own** — edit its description, synonyms, default rules and owners; receives its default alerts and has it in their digest. *Everyone* cannot be given Own.
- **Admin is a role, not a level.** Admins connect tools, define metrics, and manage people, groups, labels, grants and AI settings. The role shows them metric names and definitions, **never values**.
  - To see a metric's numbers, an admin needs a grant like anyone else. They can grant it to themselves, and the audit log marks it as a self-grant.
  - One unavoidable exception: the live preview while setting up a metric shows the value being mapped. Each preview is recorded in the audit log.
- **Effective level** = the highest level across every grant that applies (personal, group, everyone; metric or label). Grants only add; there is no "deny" grant.
- **Restricted labels:** an admin can mark a label *restricted*. Any metric carrying one is reachable **only through grants to named people**. Group and *everyone* grants never reach it, even through another label on the same metric.
- **Hidden means hidden:** a metric someone cannot see does not appear in lists, search, AI answers or "did you mean" suggestions.
- **Explainable:** each person's access page lists every metric they can see and why ("via Engineering group", "granted by Priya, 12 Dec"). Admins see the same for anyone, without values.
- **Audited:** every grant, removal, invitation, group, label, admin, tool connection, metric, preview and AI setting change is recorded with who and when. The log is append-only.
- **Checked at send time:** digests and alerts re-check the recipient's access when they are sent, so revoking access stops messages immediately.

### Enforcement
- On the web, the database rules enforce access: the stored data refuses metrics the person cannot see, independent of the screens. The same rules keep organizations apart, for background work too.
- Slack questions, digests and alerts run in the background, but whatever they show is read as the recipient, under the same database rules. Every path therefore goes through **the same single access function**, and tests prove a person without access gets nothing on each path: web, Slack DM, Slack channel, AI answer, digest, alert.

### Slack identity
- A Slack workspace belongs to exactly one organization. A Slack user is matched to a person **in that organization** by their Slack profile's email.
- **Guests, Slack Connect (external) users and anyone who is not an active person in the organization are refused**, with a one-time note to ask their admin for an invitation. Refusals show no metric names.

---

## 4. Core concepts

| Concept | Meaning |
|---|---|
| **Organization** | One customer. Everything below belongs to exactly one. |
| **Tool connection** | One connected account of one tool (e.g. "Stripe – live"), with its credentials, added by an admin. |
| **Connector** | The code that knows how to talk to one kind of tool. Built-in connectors plus the **generic connector**. |
| **Metric** | One named number with one definition: source connection, query, unit, fetch cadence, label, owners, description, synonyms. It can carry several labels. |
| **Datapoint** | `(metric, timestamp, value)`. Pulse stores only these, plus daily rollups for trends. |
| **Rule** | A condition on a metric that fires an alert: threshold, % change vs a previous period, or stale data. |
| **Subscription** | A person following a metric: a digest cadence (realtime / hourly / daily / weekly) and optionally their own rules. |
| **Alert** | A rule that fired: firing → resolved, deduplicated, with a cooldown. |

---

## 5. Integration framework (the plumbing)

Adding a tool must not need new code beyond, at most, one connector file.

### 5.1 Connector contract
Every connector, built-in or generic, provides:
- `credentials`: the fields an admin fills in (API key, site, service-account JSON…), each marked secret or not.
- `metricTemplates`: ready-made metrics with a description, unit and suggested cadence (e.g. Stripe → *MRR, new revenue today, failed payments*).
- `configSchema`: per-metric settings (e.g. a GA4 event name, a Jira JQL, a Datadog query).
- `test(credentials)`: a cheap call proving the connection works; shown as *Connected / Failing: <reason>*.
- `fetch(credentials, metricConfig, window)` → datapoints. Pull-based; must finish well within a few minutes.
- Optional `webhook`: signature verification plus event → datapoints, for tools that push (realtime).

### 5.2 Generic connector (no code)
For any HTTP/JSON API, an admin fills in a form:
- method, URL and optional request body, with `{{from}}` / `{{to}}` placeholders for the time window;
- headers, with secret values referenced by name and never shown again;
- the path to the number in the response, and an optional path to its timestamp;
- how to combine several values (sum, average, last, count);
- the fetch cadence.

They see a **live preview** of the parsed value before saving. A **generic webhook** connector is the same idea for tools that push.

### 5.3 Credentials
- Entered once by an admin and stored encrypted: never sent to a browser, never in logs, shown masked.
- Rotatable (replace) and removable. Removing one pauses its metrics with a visible *Paused: connection removed* state.

### 5.4 Fetch pipeline
- A scheduler runs **every minute** and picks the metric sources that are due (each source has a next-run time), fetching them in parallel with a per-connection concurrency cap.
- Writes are repeat-safe: one datapoint per (metric, timestamp). A retried or overlapping run never duplicates data or alerts.
- Failures are recorded per source (last success, last error, consecutive failures). After 3 consecutive failures the metric's owners are told once: *"Signups hasn't updated for 2 hours: GA4 says 'permission denied'."*
- Tools that push send events straight to Pulse (Stripe events, Datadog monitor webhooks, uptime monitors); those metrics evaluate immediately.
- Retention: raw datapoints are kept 90 days and daily rollups 2 years, pruned by a scheduled job.

### 5.5 Rule evaluation and routing
- Rules are evaluated right after each new datapoint (pull or push).
- **Daily and weekly totals are judged only once the period is finished and settled**, never on a partial count. Each metric has a settling time, because some tools report late: Google Analytics starts at 8 hours, so yesterday is judged from 08:00. We tune this on real data.
- *Stale* means no successful update for X, not "no new timestamp": re-reading the same day counts as an update.
- **Rule types:**
  - PoC: threshold (`> < ≥ ≤`, with "for N minutes"), stale data (no update for X).
  - Phase 1: % change vs a previous period.
- **Alert lifecycle:** *firing* → *resolved*. One message when it fires, an update in the same Slack thread when it resolves, and a cooldown so a flapping metric doesn't spam.
- **Recipients:** the metric's **owners** get its default rules; a **follower** gets their personal rules. Everyone's access is re-checked at send time.
- **Digests** go out at the person's chosen local time:
  - PoC: daily.
  - Phase 1: hourly and weekly.
  - One message per person groups all the metrics they own or follow: value, change vs previous period, a sparkline, and a link.

---

## 6. Slack

Pulse uses **its own Slack bot**, which supports DMs, slash commands and mentions.

- **Installed per workspace:** a Pulse admin starts "Add to Slack" from their organization, and Slack asks its own workspace admin to approve where required. Pulse keeps one bot connection per workspace, tied to that organization. The first install is ours.
- **Install status:** the Tools screen shows which of the organization's workspaces have Pulse installed, and who installed it.

- **Push:** digests and alerts arrive as DMs from the Pulse bot.
- **Ask:** DM the bot, `@Pulse` in a channel, or `/metrics <question>`.
- **Channels are not private:**
  - When asked in a channel, Pulse replies **visible only to the asker** (an ephemeral message), so a restricted number is never shown to the channel. Slack cannot attach a chart to such a reply, so the chart goes to the asker's DM.
  - Channel digests (Phase 1) may include only metrics granted to *everyone*.
- **Buttons** (all re-checking access): *Follow*, *Mute 24h* (Phase 1), *Acknowledge* (Phase 1), *Open in Pulse*.
- Slack needs a reply within 3 seconds: Pulse acknowledges at once and posts the answer when ready ("Looking that up…" is replaced by the answer).

---

## 7. Ask Pulse (AI agent)

Available in Slack and as an **Ask** panel in the web app. It answers questions about metrics the asker can see and can build simple charts and comparisons. It does not process or transform data.

### 7.1 What it can do
- Understand a question → pick metric(s), period and comparison.
- Answer with the number, its change and a short sentence.
- **Charts:** trend line, bar comparison across periods, histogram/distribution of a metric's values. Images in Slack, interactive charts on the web.
- Compare across timelines (this week vs last, same day last month, month to date vs last month).
- Ask back when unsure: "Signups or signup rate?" with buttons.

### 7.2 How it is built
- One AI model behind an interface, so the provider can be swapped. **Azure is the first provider**, using Pulse's own account.
- The agent gets **read-only tools**, each scoped to the asker's access:
  - `find_metrics(text)`
  - `get_series(metric, from, to, granularity)`
  - `compare(metric, periodA, periodB)`
  - `stats(metric, period)`: min, max, average, distribution buckets
  - `make_chart(kind, series…)`
- **All arithmetic happens in the tools, not in the model.** Charts are drawn by code from tool output; the model only picks what to draw.
- At most 5 tool steps per question.
- The question-understanding step sits behind a fixed interface (*question + the asker's visible metrics → metric, period, comparison*). This lets a trained decision model replace it later (Phase 2) without changing anything else. Every question and how it was understood is logged; that log becomes the training data.

### 7.3 Guardrails
1. **Scope:** the model only ever sees the names and descriptions of metrics the asker can see, and data only through tools that enforce access, with the database check behind them.
2. **No invented numbers:** before a reply is sent, every number in it must come from a tool result. The model writes references and code fills in the values. If the model writes a number itself, the reply falls back to a plain template answer built from the tool output.
3. **No actions:** the agent has no tools that write, change access, create rules or post anywhere. Following and alerting happen through buttons, under the person's own permissions.
4. **Prompt-injection blast radius:** at worst a trick makes the agent pick another metric the asker could already see, or answer badly. It cannot reach other data.
5. **Limits:**
   - questions per person per hour (default 30);
   - question length (500 characters);
   - a monthly AI spend cap per organization (default US$20);
   - questions unrelated to metrics get a polite refusal.
6. **Channel privacy:** answers in channels are visible only to the asker (§6).
7. **Logs:** question, the metrics and periods chosen, tool calls and the reply. Admins see the question and metrics, but the reply only once it is complete and only if they can see every metric in it. Kept in Pulse's database; no automatic deletion until the data pipeline exists (Phase 2).
8. **Kill switch:** admins can turn the AI off. Exact commands (`/metrics signups last-week`) still work without it.

---

## 8. Web app screens

| Screen | Who | Purpose |
|---|---|---|
| **Sign up, sign in** | everyone | Create an organization, accept an invitation, sign in with password or Google, reset a password. |
| **People** | admin | Invite, remove, groups, admins. |
| **Home / My metrics** | everyone | Followed and owned metrics: value, trend, status. Firing alerts at the top. |
| **Explore** | everyone | Every metric the person can see: search, filter by label, *Follow*. |
| **Metric page** | see+ | Definition, owners, chart, history, rules, followers (to owners), *Follow* / *Add my alert*. |
| **Ask** | everyone | Chat panel with charts (§7). |
| **Tools** | admin | Connections: add (built-in or generic), test, status, last fetch, errors. |
| **Metrics admin** | admin (owners edit from the Metric page) | Create from a template or the generic connector, live preview, label, owners, cadence, default rules, synonyms. |
| **Access** | admin | Labels; grants by person, group or everyone; "why can X see Y". |
| **Audit** | admin | Append-only log of people, access, tool, metric and AI setting changes. |
| **My settings** | everyone | Digest time and time zone, quiet hours (Phase 1), Slack link status, "what can I see". |

---

## 9. Phases

### Phase 0 — PoC (this build)
Goal: prove the whole loop for the product team on real Google Analytics data, with access and organization separation fully enforced.

**Connectors:**
- **Google Analytics 4** (Data API, service account) → DAU, signups (event count), click-through (event ratio). First, on real data.
- **Generic HTTP/JSON connector** with a live preview.

**Next, one at a time once Google Analytics works end to end:** HTTP uptime probe (uptime, response time), Stripe (new revenue, MRR, failed payments), Datadog (p95 latency, error rate, DB CPU/connections), Jira (velocity, open bugs, cycle time).

**Accounts:** organizations, sign-up, invitations, password and Google sign-in, groups. While Pulse is a PoC, only listed email addresses can create an organization, because each one can spend on our AI account.

**Access:** the full model in §3: grants, labels, the three levels, the admin role, restricted labels, the per-user "what can I see and why", the audit log, enforcement on every path.

**Chat:** Ask Pulse in Slack (DM, mention, `/metrics`, ephemeral in channels) and on the web, with charts and comparisons and every guardrail in §7.3.

**Routing (minimal):**
- owners: threshold and stale-data alerts, firing/resolved;
- personal threshold and stale-data alerts, for people with *Alert*;
- owners and followers: a daily digest.

The core promise is pushing metrics to owners, so the PoC includes this minimal version to prove it.

**PoC exit criteria:**
1. A product manager receives a daily digest of real Google Analytics metrics and can ask for any of them in Slack. Each later connector repeats this for its own persona.
2. A test junior-dev account gets nothing about a restricted revenue metric on any path: web, Slack DM, Slack channel, AI answer, digest, alert. The same holds for an admin without a grant, and for a person in another organization. This is proven by automated tests.
3. An admin connects a tool with the generic connector and maps a metric in under 10 minutes, without code.
4. A threshold breach on a metric polled every minute reaches its owner within 2 minutes.
5. No AI reply contains a number missing from its tool results (tested with adversarial prompts).

### Phase 1 — Pilot (one or two teams, daily use)
- **Enterprise sign-in:** Entra ID, Okta and SAML single sign-on, automatic user provisioning, groups from the identity provider.
- **More connectors:**
  - Tech: Prometheus/Grafana, Better Stack / UptimeRobot, Sentry, PagerDuty.
  - Product: PostHog, Mixpanel.
  - Projects: Asana, Linear, **Slack Lists**.
  - Code: **GitHub**, through a read-only connection (PRs merged, cycle time, releases).
  - Revenue: **Zoho Books**.
- **Realtime by push:** webhooks from Stripe, Datadog monitors, uptime monitors, and the generic webhook connector.
- **Routing:** hourly and weekly digests, % change rules, Mute/Acknowledge buttons, quiet hours, a backup owner when an alert isn't acknowledged within X minutes, channel digests (everyone-granted metrics only).
- Metric health page: stale sources, failing connections, noisiest rules (to fight alert fatigue).

### Phase 2 — Platform
- **Data pipeline** *(noted, not designed)*: move question logs and usage data from the database to a warehouse, with its own retention and per-organization deletion.
- **Decision model** replaces the AI for understanding questions, trained on the question logs, only for organizations whose terms allow it; the AI stays only as a fallback.
- **Connector kit:** a documented template so any engineer can add a built-in connector in one file, with a test harness.
- Simple anomaly rules: today vs the same weekday over the last 4 weeks.
- "Why did it change?" explanations, which need the AI to read the asker's visible data; this sits behind its own permission.
- Other assistants (Claude, an MCP client) can ask Pulse with the same scoped access.
- Microsoft Teams and email as extra delivery channels.

---

## 10. Constraints and platform facts

- **Platform:** Pulse is a standalone application: a web server, a background worker and its own Postgres database, shipped as containers. It provides its own accounts and sign-in, scheduler, credential encryption and access enforcement.
- **Hosting:** Azure. The builder supplies the details at deployment. Nothing before that depends on them.
- **Email:** invitations, address verification and password resets need an email-sending service.
- **Tools** (Datadog, GA4, Stripe, Jira, …) are called directly with each tool's own API key or service account.
- **GitHub** needs its own read-only connection, which is why it moves to Phase 1.
- **Slack** uses Pulse's own Slack app (bot token and signing secret). A Slack workspace admin must install it. Slack events and webhooks need Pulse to be reachable at a public HTTPS address.
- **AI** runs on Azure to begin with, through Pulse's own account. Charts are drawn by code, never by an image model.
- **Time:** all times are stored in UTC, and digests are sent in each person's own time zone.

---

## 11. Open decisions

**Decided (2026-12-22)**
1. **Several companies, one shared system.** Pulse is a multi-tenant product from the start: one app and one database, with organizations kept apart by the database rules (§3). A separate copy or database per customer was considered and set aside to keep the PoC manageable.
2. **Admins see no values by default.** A self-grant works and shows in the audit log.
3. **Sign-in:** email and password, plus Google.
4. **First admin:** whoever sets up the organization.
5. **AI:** swappable, starting on Azure.
6. **Hosting:** Azure; details come at deployment.
7. **Connectors:** Google Analytics first, then the others one at a time. The product team is the pilot.
8. **Question logs:** stay in the database for now, with a data pipeline to a warehouse later.
9. **Mockup approved:** [Pulse PoC mockup](https://claude.ai/artifact/4EfeRU1cYCdKzBy6rssg8N).

**Still open** (none blocks starting)
- **Azure AI model:** which model and deployment. Needed for the Ask work.
- **Email-sending service** and sender address. Needed before inviting real people; local development prints emails instead.
- **Azure hosting details.** Needed at deployment.
- **Customer terms:** whether question logs may be used for training. Needed before Phase 2.

**Settled by the builder** (my calls; tell me if any is wrong)
- The email address is the username; people join by invitation only.
- Groups are managed inside Pulse until enterprise sign-in arrives.
- Someone in Slack without a Pulse account gets nothing, not even *everyone* metrics.
- Admins see metric names and definitions, but no values.
- Restricted labels accept grants to named people only.
- Owners can add and remove individual owners of their metric; admins manage the rest.
- The PoC includes the generic connector beside Google Analytics.
- AI limits: 30 questions per person per hour, 500 characters per question, US$20 per organization per month.
- Data retention: raw datapoints 90 days, daily rollups 2 years.
- Alert cooldown: 30 minutes per rule per recipient.
- Default digest time: 9:00 in the person's time zone.

### Approaches considered
- **A. One standalone app holding connectors, scheduler, access and Slack** (chosen). Access is enforced in one place, in Pulse's own database, organizations are kept apart there too, and admins add tools without code. Trade-offs: each fetch must stay small and fast, which suits metrics, and Pulse runs its own sign-in, scheduler and credential storage.
- **A2. A separate copy of Pulse per customer**, each in its own cloud account or network (set aside, 2026-12-22): stronger isolation, but a fixed cost per customer, updates rolled out one by one, and a shared Slack router. Every row carries its organization, so one customer's data can still be moved to its own database later if a contract requires it.
- **B. Read from a central data warehouse** (rejected): every new metric would wait on the data team again, which is the problem being removed.
