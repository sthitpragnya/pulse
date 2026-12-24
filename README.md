# Pulse

Pulse connects the tools your teams already use and sends every metric to the people who own or follow it, on Slack.
Anyone can ask for a number in plain language, and nobody sees a metric they were not given access to.

> **Status: proof of concept, in development.** Pulse is one app now: the screens, a web server and a worker. It has never
> been connected to the real Google, Slack, an AI model or a mail service; those have only been simulated in tests. The web
> server does not start in production yet, as there is no mail service. Do not use it with real data yet.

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

## Try it with the demo company

You need Node 24 or later, and Docker.

```sh
npm install
docker compose up -d --wait     # Postgres on 127.0.0.1:5440

cat > .env <<EOF
NODE_ENV=development
DATABASE_URL=postgres://pulse_app:pulse_app@127.0.0.1:5440/pulse
DATABASE_OWNER_URL=postgres://pulse_owner:pulse_owner@127.0.0.1:5440/pulse
PULSE_MASTER_KEY=$(openssl rand -base64 32)
PULSE_DEV_LOGIN=1
EOF

npm run migrate
npm run seed-demo               # an invented company, Fernhill Bikes, with two months of numbers
npm run dev                     # leave it running, and open one of the links below
```

`PULSE_DEV_LOGIN=1` lets these links sign you in without a password. It works only in development. Opening another link
changes who you are.

| Open this | You are | What to look at |
|---|---|---|
| <http://localhost:5180/auth/dev?email=tomas@fernhill.test> | Tomas, who owns metrics | Home with a firing alert, and the metric pages, where he can change limits |
| <http://localhost:5180/auth/dev?email=ines@fernhill.test> | Ines, who may only look | Home with the three metrics she follows |
| <http://localhost:5180/auth/dev?email=viktor@fernhill.test> | Viktor, owner of a restricted metric | Monthly recurring revenue, which nobody else can see |
| <http://localhost:5180/auth/dev?email=mara@fernhill.test> | Mara, the admin | People, Tools, Metrics, Access and Audit. She sees no values, as nobody has given her access to any. |

In Ask, an exact command such as `signups last week` or `orders last week vs previous` is answered without an AI model, as
Tomas or Ines. Anything freer says that AI is off, until one is set up below.

The demo's values were made up when it was seeded, and no tool sends new ones, so today's figures age. The worker logs the
demo's digests and alert as undeliverable, because no Slack is connected.

### The built app

`npm run dev` serves the pages through Vite. To run what a deployment would run, stop it and start:

```sh
npm run build
PULSE_BASE_URL=http://localhost:3100 npm run start:web     # and `npm run start:worker` in another terminal
```

Everything is then on <http://localhost:3100>, so use the links above with 3100 in place of 5180. Once built, the server
on port 3100 keeps serving those pages also under `npm run dev`; the current ones are on port 5180.

### Your own organization

Set `PULSE_SIGNUP_ALLOWLIST` to your address, and open <http://localhost:5180/signup>. In development no mail is sent: the
server prints it, with the link to confirm your address, in the terminal.

### If your local database is older

Until the first deployment, migrations are edited in place, and `npm run migrate` does not notice that. If pages fail with
"internal" after an update, use a new database. This keeps the old one:

```sh
docker compose exec postgres createdb -U pulse_owner pulse_new
```

Then change `/pulse` to `/pulse_new` at the end of both addresses in `.env`, and run `npm run migrate` and
`npm run seed-demo` again. To delete everything and start afresh instead, run `docker compose down -v`: it **deletes every
local Pulse database** for good.

`PULSE_MASTER_KEY` encrypts the stored credentials of connected tools. If you lose it, they cannot be read again.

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
| `npm run e2e` | Browser tests. Once before: `npx playwright install --with-deps chromium`. |
| `npm run build` | Builds the web app into `dist/web` |
| `npm run migrate` | Applies new database migrations |
| `npm run seed-demo` | Fills an empty development database with the demo company |
| `npm run dev` | Web server, worker and Vite, which reload when a file changes |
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
