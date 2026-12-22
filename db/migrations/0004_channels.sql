CREATE TABLE slack_workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  team_id text NOT NULL,
  name text, -- as Slack gave it at install
  bot_token_encrypted bytea, -- null once wiped from a removed workspace
  installed_by uuid NOT NULL,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, team_id),
  CHECK (bot_token_encrypted IS NOT NULL OR removed_at IS NOT NULL),
  FOREIGN KEY (org_id, installed_by) REFERENCES persons (org_id, id)
);

-- One live install per workspace; a removed one does not keep another organization out (R47).
CREATE UNIQUE INDEX ON slack_workspaces (team_id) WHERE removed_at IS NULL;

CREATE TABLE slack_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  team_id text NOT NULL,
  slack_user_id text NOT NULL,
  person_id uuid, -- null for a Slack user who is not linked yet
  checked_at timestamptz,
  link_prompted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, slack_user_id),
  -- Uniqueness is across organizations, so without this one could claim users of another's workspace.
  FOREIGN KEY (org_id, team_id) REFERENCES slack_workspaces (org_id, team_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, person_id) REFERENCES persons (org_id, id)
);
CREATE INDEX ON slack_identities (person_id);

CREATE TABLE slack_events (
  event_id text PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES orgs,
  received_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ask_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  person_id uuid NOT NULL,
  surface text NOT NULL CHECK (surface IN ('web', 'slack_dm', 'slack_channel', 'slash')),
  question text NOT NULL,
  interpretation jsonb,
  tool_calls jsonb,
  metric_ids uuid[], -- every metric the reply used; null until the answer is complete (R9)
  reply text,
  fallback_used boolean NOT NULL DEFAULT false,
  cost_usd numeric NOT NULL DEFAULT 0,
  at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, person_id) REFERENCES persons (org_id, id)
);
CREATE INDEX ON ask_log (org_id, at);

-- pulse_user gets nothing on the slack tables.
CALL app.protect('slack_workspaces', 'slack_identities', 'slack_events', 'ask_log');
GRANT SELECT, INSERT, UPDATE, DELETE ON slack_workspaces, slack_identities, slack_events, ask_log TO pulse_org;

CREATE POLICY own ON ask_log FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND person_id = (SELECT app.current_person()));
GRANT SELECT ON ask_log TO pulse_user;

CREATE POLICY routing ON slack_workspaces FOR SELECT TO pulse_platform USING (true);
GRANT SELECT (id, org_id, team_id, removed_at) ON slack_workspaces TO pulse_platform;

-- interpretation and tool_calls are left out: only metric_ids decides, and only the reply is checked against it.
CREATE FUNCTION app.admin_ask_log() RETURNS TABLE (
  id uuid, person_id uuid, surface text, question text, metric_ids uuid[], reply text, reply_hidden boolean,
  fallback_used boolean, cost_usd numeric, at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, public, pg_temp AS $$
  SELECT q.id, q.person_id, q.surface, q.question, q.metric_ids,
    CASE WHEN v.ok THEN q.reply END, NOT v.ok, q.fallback_used, q.cost_usd, q.at
  FROM public.ask_log q
  -- <@ is null for a null list, true for an empty one, false for an unknown or null id.
  CROSS JOIN LATERAL (SELECT coalesce(
    q.metric_ids <@ ARRAY(SELECT a.metric_id FROM app.access(app.current_person()) a), false) AS ok) v
  WHERE q.org_id = app.current_org() AND app.is_admin(app.current_person())
$$;
GRANT EXECUTE ON FUNCTION app.admin_ask_log() TO pulse_user;
