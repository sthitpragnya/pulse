CREATE TABLE connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs,
  kind text NOT NULL,
  name text NOT NULL,
  credentials_encrypted bytea, -- null once wiped from a removed connection
  status text NOT NULL DEFAULT 'untested' CHECK (status IN ('untested', 'connected', 'failing', 'removed')),
  status_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  CHECK (credentials_encrypted IS NOT NULL OR status = 'removed')
);

CREATE TABLE metric_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  metric_id uuid NOT NULL UNIQUE,
  connection_id uuid NOT NULL,
  config jsonb NOT NULL,
  cadence_seconds int NOT NULL CHECK (cadence_seconds >= 60),
  next_run_at timestamptz DEFAULT now(), -- null while paused: pulse_platform cannot read paused_reason
  lease_until timestamptz,
  last_success_at timestamptz,
  last_error text,
  consecutive_failures int NOT NULL DEFAULT 0,
  paused_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, metric_id) REFERENCES metrics (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, connection_id) REFERENCES connections (org_id, id)
);
CREATE INDEX ON metric_sources (next_run_at);
CREATE INDEX ON metric_sources (connection_id);

CREATE TABLE datapoints (
  org_id uuid NOT NULL,
  metric_id uuid NOT NULL,
  ts timestamptz NOT NULL,
  -- NaN sorts above infinity, so this rejects all three.
  value double precision NOT NULL CHECK (value > '-infinity' AND value < 'infinity'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (metric_id, ts),
  FOREIGN KEY (org_id, metric_id) REFERENCES metrics (org_id, id) ON DELETE CASCADE
);

CREATE TABLE rollups_daily (
  org_id uuid NOT NULL,
  metric_id uuid NOT NULL,
  day date NOT NULL,
  avg double precision NOT NULL,
  sum double precision NOT NULL,
  last double precision NOT NULL,
  min double precision NOT NULL,
  max double precision NOT NULL,
  count int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (metric_id, day),
  CHECK (least(avg, sum, last, min, max) > '-infinity' AND greatest(avg, sum, last, min, max) < 'infinity'),
  FOREIGN KEY (org_id, metric_id) REFERENCES metrics (org_id, id) ON DELETE CASCADE
);

CREATE TABLE rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  metric_id uuid NOT NULL,
  person_id uuid, -- null: the metric's default rule
  kind text NOT NULL CHECK (kind IN ('threshold', 'stale')),
  op text CHECK (op IN ('>', '<', '>=', '<=')),
  threshold double precision CHECK (threshold > '-infinity' AND threshold < 'infinity'),
  for_minutes int NOT NULL DEFAULT 0 CHECK (for_minutes >= 0),
  stale_minutes int CHECK (stale_minutes > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  CHECK (CASE kind WHEN 'threshold' THEN num_nulls(op, threshold) = 0 ELSE stale_minutes IS NOT NULL END),
  FOREIGN KEY (org_id, metric_id) REFERENCES metrics (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, person_id) REFERENCES persons (org_id, id)
);
CREATE INDEX ON rules (metric_id);

CREATE TABLE alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('firing', 'resolved')),
  fired_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  value double precision, -- none for a stale alert
  -- The condition it fired on, so that editing the rule does not rewrite what happened.
  op text CHECK (op IN ('>', '<', '>=', '<=')),
  threshold double precision,
  stale_minutes int,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, rule_id) REFERENCES rules (org_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX ON alerts (rule_id) WHERE state = 'firing';
CREATE INDEX ON alerts (rule_id, fired_at);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  person_id uuid NOT NULL,
  metric_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (person_id, metric_id),
  FOREIGN KEY (org_id, person_id) REFERENCES persons (org_id, id),
  FOREIGN KEY (org_id, metric_id) REFERENCES metrics (org_id, id) ON DELETE CASCADE
);
CREATE INDEX ON subscriptions (metric_id);

CREATE TABLE outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  kind text NOT NULL,
  person_id uuid NOT NULL,
  payload jsonb NOT NULL, -- ids only, never values: access is checked again when sending
  dedupe_key text NOT NULL,
  not_before timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'failed')),
  attempts int NOT NULL DEFAULT 0,
  claimed_at timestamptz,
  slack_channel text,
  slack_ts text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, dedupe_key),
  FOREIGN KEY (org_id, person_id) REFERENCES persons (org_id, id)
);
CREATE INDEX ON outbox (not_before) WHERE status = 'pending';

-- Removing a person (R15). Runs again when they come back, for anything given to them while removed.
CREATE FUNCTION app.clear_removed_person() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
BEGIN
  IF NEW.status = 'removed' THEN
    NEW.is_admin := false;
    NEW.invite_token_hash := NULL;
    NEW.invite_expires_at := NULL;
  END IF;
  DELETE FROM public.grants g WHERE g.person_id = NEW.id;
  DELETE FROM public.person_groups pg WHERE pg.person_id = NEW.id;
  DELETE FROM public.subscriptions s WHERE s.person_id = NEW.id;
  DELETE FROM public.rules r WHERE r.person_id = NEW.id; -- and, by cascade, their alerts
  -- 'sending' too, so that a claim left by a crashed worker is not picked up again.
  UPDATE public.outbox o SET status = 'skipped' WHERE o.person_id = NEW.id AND o.status IN ('pending', 'sending');
  RETURN NEW;
END
$$;
CREATE TRIGGER clear_removed_person BEFORE UPDATE ON persons
  FOR EACH ROW WHEN (OLD.status <> NEW.status AND 'removed' IN (OLD.status, NEW.status))
  EXECUTE FUNCTION app.clear_removed_person();

CALL app.protect('connections', 'metric_sources', 'datapoints', 'rollups_daily', 'rules', 'alerts',
  'subscriptions', 'outbox');
GRANT SELECT, INSERT, UPDATE, DELETE ON connections, metric_sources, datapoints, rollups_daily, rules, alerts,
  subscriptions, outbox TO pulse_org;

CREATE POLICY admin ON connections FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND (SELECT app.is_admin(app.current_person())));
-- Never credentials_encrypted.
GRANT SELECT (id, org_id, kind, name, status, status_reason, created_at) ON connections TO pulse_user;

CREATE POLICY granted ON metric_sources FOR SELECT TO pulse_user
  USING (metric_id IN (SELECT a.metric_id FROM app.access(app.current_person()) a));
-- Freshness only: config and last_error can carry details of the tool.
GRANT SELECT (org_id, metric_id, cadence_seconds, last_success_at, paused_reason) ON metric_sources TO pulse_user;

CREATE POLICY granted ON datapoints FOR SELECT TO pulse_user
  USING (metric_id IN (SELECT a.metric_id FROM app.access(app.current_person()) a));
CREATE POLICY granted ON rollups_daily FOR SELECT TO pulse_user
  USING (metric_id IN (SELECT a.metric_id FROM app.access(app.current_person()) a));
-- Other people's personal rules stay theirs.
CREATE POLICY granted ON rules FOR SELECT TO pulse_user USING (
  metric_id IN (SELECT a.metric_id FROM app.access(app.current_person()) a)
  AND (person_id IS NULL OR person_id = (SELECT app.current_person()))
);
-- rules is itself filtered here.
CREATE POLICY granted ON alerts FOR SELECT TO pulse_user USING (rule_id IN (SELECT r.id FROM public.rules r));

CREATE POLICY own ON subscriptions FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND person_id = (SELECT app.current_person()));
CREATE POLICY own ON outbox FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND person_id = (SELECT app.current_person()));
GRANT SELECT ON datapoints, rollups_daily, rules, alerts, subscriptions, outbox TO pulse_user;

CREATE POLICY routing ON connections FOR SELECT TO pulse_platform USING (true);
CREATE POLICY routing ON metric_sources FOR SELECT TO pulse_platform USING (true);
CREATE POLICY routing ON outbox FOR SELECT TO pulse_platform USING (true);
GRANT SELECT (id, org_id, status) ON connections TO pulse_platform;
GRANT SELECT (id, org_id, metric_id, connection_id, next_run_at, lease_until) ON metric_sources TO pulse_platform;
GRANT SELECT (id, org_id, kind, status, not_before, claimed_at, attempts) ON outbox TO pulse_platform;

-- Definitions of every metric for admins, never a value. Personal rules are left out: they are not part of the
-- definition, and a threshold someone chose hints at the value.
CREATE FUNCTION app.admin_metrics() RETURNS TABLE (
  id uuid, slug text, name text, description text, unit text, grain text, rollup text, time_zone text,
  settle_minutes int, synonyms text[], source_url text, archived_at timestamptz, labels jsonb, rules jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, public, pg_temp AS $$
  SELECT m.id, m.slug, m.name, m.description, m.unit, m.grain, m.rollup, m.time_zone,
    m.settle_minutes, m.synonyms, m.source_url, m.archived_at,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'restricted', l.restricted) ORDER BY l.name), '[]')
     FROM public.metric_labels ml JOIN public.labels l ON l.id = ml.label_id WHERE ml.metric_id = m.id),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'kind', r.kind, 'op', r.op, 'threshold', r.threshold,
       'for_minutes', r.for_minutes, 'stale_minutes', r.stale_minutes) ORDER BY r.created_at), '[]')
     FROM public.rules r WHERE r.metric_id = m.id AND r.person_id IS NULL)
  FROM public.metrics m
  WHERE m.org_id = app.current_org() AND app.is_admin(app.current_person())
$$;
GRANT EXECUTE ON FUNCTION app.admin_metrics() TO pulse_user;
