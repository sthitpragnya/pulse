-- Tables live in public, functions in app. Row security and rights for these tables are in 0002.
CREATE SCHEMA app;
GRANT USAGE ON SCHEMA app TO pulse_user, pulse_org, pulse_platform;

-- Functions are executable by PUBLIC unless this is removed. Without IN SCHEMA on purpose:
-- the per-schema form cannot take away the built-in default.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  name text NOT NULL,
  password_hash text,
  google_sub text UNIQUE,
  email_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE account_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify', 'reset')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON account_tokens (account_id);

-- Sign-in and similar attempts, counted for rate limits. No org_id: they happen before anyone is signed in.
CREATE TABLE auth_attempts (
  kind text NOT NULL,
  key_hash text NOT NULL, -- never the plain email or address
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON auth_attempts (kind, key_hash, created_at);

CREATE TABLE orgs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- UNIQUE (org_id, id), here and below, is the target of foreign keys that include the organization.
CREATE TABLE persons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs,
  account_id uuid REFERENCES accounts,
  email text NOT NULL CHECK (email = lower(email)),
  name text, -- from the account; null until an invitation is accepted
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'removed')),
  is_admin boolean NOT NULL DEFAULT false,
  invite_token_hash text UNIQUE,
  invite_expires_at timestamptz,
  time_zone text NOT NULL DEFAULT 'UTC',
  digest_time time NOT NULL DEFAULT '09:00',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, email),
  UNIQUE (account_id, org_id),
  UNIQUE (id, account_id),
  CHECK (status <> 'active' OR account_id IS NOT NULL),
  CHECK (status <> 'removed' OR NOT is_admin AND invite_token_hash IS NULL)
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  account_id uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
  person_id uuid,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A session can only act as a person of its own account.
  FOREIGN KEY (person_id, account_id) REFERENCES persons (id, account_id) ON DELETE SET NULL (person_id)
);
CREATE INDEX ON sessions (account_id);
CREATE INDEX ON sessions (person_id);

CREATE TABLE groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE person_groups (
  org_id uuid NOT NULL,
  person_id uuid NOT NULL,
  group_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, group_id),
  FOREIGN KEY (org_id, person_id) REFERENCES persons (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, group_id) REFERENCES groups (org_id, id) ON DELETE CASCADE
);
CREATE INDEX ON person_groups (group_id);

CREATE TABLE metrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  unit text NOT NULL CHECK (unit IN ('count', 'percent', 'ms', 'seconds', 'days') OR unit ~ '^currency:[A-Z]{3}$'),
  grain text NOT NULL CHECK (grain IN ('instant', 'day', 'week')),
  rollup text NOT NULL CHECK (rollup IN ('avg', 'sum', 'last', 'max')),
  time_zone text NOT NULL DEFAULT 'UTC',
  settle_minutes int NOT NULL DEFAULT 0 CHECK (settle_minutes >= 0),
  synonyms text[] NOT NULL DEFAULT '{}',
  source_url text,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE labels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs,
  name text NOT NULL,
  restricted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE metric_labels (
  org_id uuid NOT NULL,
  metric_id uuid NOT NULL,
  label_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (metric_id, label_id),
  FOREIGN KEY (org_id, metric_id) REFERENCES metrics (org_id, id) ON DELETE CASCADE,
  -- No cascade: deleting a restricted label would silently open its metrics to group grants.
  FOREIGN KEY (org_id, label_id) REFERENCES labels (org_id, id)
);
CREATE INDEX ON metric_labels (label_id);

CREATE TABLE grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  who_kind text NOT NULL CHECK (who_kind IN ('person', 'group', 'everyone')),
  person_id uuid,
  group_id uuid,
  metric_id uuid,
  label_id uuid,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 3),
  granted_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((who_kind = 'person') = (person_id IS NOT NULL)),
  CHECK ((who_kind = 'group') = (group_id IS NOT NULL)),
  CHECK (num_nonnulls(metric_id, label_id) = 1),
  CHECK (who_kind <> 'everyone' OR level <= 2),
  FOREIGN KEY (org_id, person_id) REFERENCES persons (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, group_id) REFERENCES groups (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, metric_id) REFERENCES metrics (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, label_id) REFERENCES labels (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, granted_by) REFERENCES persons (org_id, id),
  -- The same grant twice would survive removing one of them.
  UNIQUE NULLS NOT DISTINCT (org_id, person_id, group_id, metric_id, label_id, level)
);
CREATE INDEX ON grants (group_id);
CREATE INDEX ON grants (metric_id);
CREATE INDEX ON grants (label_id);

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  actor_person_id uuid, -- null when nobody in Pulse did it, such as an uninstall inside Slack
  action text NOT NULL,
  target text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT clock_timestamp(), -- not now(): the change may have waited for a lock
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, actor_person_id) REFERENCES persons (org_id, id)
);
CREATE INDEX ON audit_log (org_id, at);

CREATE TABLE app_settings (
  org_id uuid PRIMARY KEY REFERENCES orgs,
  ai_enabled boolean NOT NULL DEFAULT true,
  ai_monthly_cap_usd numeric NOT NULL DEFAULT 20 CHECK (ai_monthly_cap_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
