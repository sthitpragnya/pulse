# Pulse

Pulse connects the tools your teams already use and sends every metric to the people who own or follow it, on Slack.
Anyone can ask for a number in plain language, and nobody sees a metric they were not given access to.

> **Status: proof of concept, in development.** The parts below are built, tested and run together as a web server and a
> worker, but there are no screens yet. Google, Slack, the AI model and email have only been simulated so far, and the web
> server does not start in production, as there is no mail service. Do not use it with real data yet.

## What it does

- **Metrics from your tools.** Google Analytics 4, or any tool with a JSON API through the generic connector. No code
  needed to add a metric.
- **Alerts and digests.** The owner hears when a limit is crossed and when it is back to normal. Everyone can get a daily
  digest at their own local time.
- **Ask.** Questions such as "how were signups last week?" in Slack or on the web. Values come from stored data, never
  from the model.
- **Scoped access.** Access is given to a person, a group or everyone, on a metric or a label. A restricted label is open
  to named people only. Admins see no values by default, and every change is in the audit log.
- **Many organizations, kept apart.** One app and one database, separated by Postgres row-level security.

## Run it locally

You need Node 24 or later, and Docker.

```sh
npm install
docker compose up -d --wait     # Postgres on 127.0.0.1:5440

cat > .env <<EOF
NODE_ENV=development
DATABASE_URL=postgres://pulse_app:pulse_app@127.0.0.1:5440/pulse
DATABASE_OWNER_URL=postgres://pulse_owner:pulse_owner@127.0.0.1:5440/pulse
PULSE_MASTER_KEY=$(openssl rand -base64 32)
EOF

npm run migrate
npm run dev                     # web on http://localhost:5180, server on port 3100
```

This starts the web server, the worker and Vite. The API answers, but the page is empty until the screens are built.

`PULSE_MASTER_KEY` encrypts the stored credentials of connected tools. If you lose it, they cannot be read again.

Until the first deployment, migrations are edited in place. If `npm run migrate` leaves you with an old schema, start again
with `docker compose down -v`, which **deletes the local database**.

### Optional settings

Leave a whole group out to turn that feature off. A group that is only partly set stops the app from starting.

| Feature | Variables |
|---|---|
| Google sign-in | `PULSE_GOOGLE_CLIENT_ID`, `PULSE_GOOGLE_CLIENT_SECRET` |
| Slack | `PULSE_SLACK_CLIENT_ID`, `PULSE_SLACK_CLIENT_SECRET`, `PULSE_SLACK_SIGNING_SECRET` |
| Ask | `PULSE_AI_PROVIDER`, `PULSE_AI_ENDPOINT`, `PULSE_AI_KEY`, `PULSE_AI_MODEL`, `PULSE_AI_INPUT_USD_PER_MTOK`, `PULSE_AI_OUTPUT_USD_PER_MTOK` |
| Public address | `PULSE_BASE_URL` (https, required in production), `PULSE_PROXY_HOPS` |
| Creating organizations | `PULSE_SIGNUP_ALLOWLIST` (email addresses, separated by commas). Nobody else can create one, so set it to your own address first. |

[`src/lib/env.ts`](src/lib/env.ts) has the exact rules.

## Commands

| Command | What it does |
|---|---|
| `npm run check` | Type check and all tests. Postgres must be running. |
| `npm run build` | Builds the web app into `dist/web` |
| `npm run migrate` | Applies new database migrations |
| `npm run seed-demo` | Fills an empty development database with an invented organization. To sign in to it, set `PULSE_DEV_LOGIN=1` in `.env`. |
| `npm run start:web`, `npm run start:worker` | Start one process |

## Where things are

| Path | What is there |
|---|---|
| `src/access` | Accounts, organizations, people, groups, grants, audit log |
| `src/connectors` | Connections to tools, and the metrics read from them |
| `src/pipeline` | Fetching, alert rules, digests, delivery |
| `src/slack` | Slack app: installation, events, messages |
| `src/ask` | Questions, and the checks on what the model writes |
| `src/metrics` | Periods, summaries and number formats that all parts share |
| `src/contracts` | Types and API shapes between the parts |
| `src/server`, `src/worker`, `src/web` | The two processes, and the web app |
| `db/migrations` | Database schema. `app.access` alone decides who can see what. |

Background: the [product requirements](PRD.md), the [build plan](docs/superpowers/plans/2026-12-22-pulse-poc.md) and the
[decisions made while building](docs/superpowers/plans/2026-12-22-pulse-poc-rulings.md).

## Licence

No licence has been chosen yet, so all rights are reserved. The password lists in `src/access` come from SecLists; see
[their licence](src/access/common-passwords.LICENSE).
