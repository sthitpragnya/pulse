-- SECURITY DEFINER functions run as the table owner, past row security, so each one limits itself to
-- app.current_org(). Inside them current_user is the owner; the setting `role` still names the wrapper's role.

-- Who and where

CREATE FUNCTION app.current_person() RETURNS uuid
LANGUAGE sql STABLE SET search_path = app, public, pg_temp AS $$
  SELECT CASE WHEN current_setting('role') = 'pulse_user'
    THEN nullif(current_setting('pulse.person_id', true), '')::uuid END
$$;

-- The role decides the source: a person's organization comes only from their active row, so pulse.org_id
-- means nothing in asPerson, and an invited or removed person has none.
-- plpgsql, because it keeps its plan: as sql it was planned again in every call of app.access.
CREATE FUNCTION app.current_org() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = app, public, pg_temp AS $$
BEGIN
  RETURN CASE current_setting('role')
    WHEN 'pulse_user' THEN
      (SELECT p.org_id FROM public.persons p WHERE p.id = app.current_person() AND p.status = 'active')
    WHEN 'pulse_org' THEN nullif(current_setting('pulse.org_id', true), '')::uuid
  END;
END
$$;

CREATE FUNCTION app.is_admin(p_person uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.persons p
    WHERE p.id = p_person AND p.org_id = app.current_org() AND p.status = 'active' AND p.is_admin
  )
$$;

-- Access: decided in app.access and nowhere else

-- One row per grant that reaches a metric. Composite foreign keys keep every joined row in one organization.
-- With p_metric, only the rows for that metric, reading only the grants on it and on its labels.
-- jit: compiling takes ten times as long as running; the planner cannot know that one half of the UNION is empty.
CREATE FUNCTION app.access(p_person uuid, p_metric uuid DEFAULT NULL)
RETURNS TABLE (metric_id uuid, level smallint, via text, grant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, public, pg_temp SET jit = off AS $$
  -- MATERIALIZED and the scalar subqueries below: look up a few rows by index for the few grants a person has,
  -- instead of reading whole tables on every call.
  WITH mine AS MATERIALIZED (
    SELECT g.*
    FROM public.persons p
    JOIN (
      SELECT a.*, coalesce(a.metric_id, ml.metric_id) AS reaches
      FROM public.grants a LEFT JOIN public.metric_labels ml ON ml.label_id = a.label_id
      WHERE p_metric IS NULL
      UNION ALL
      SELECT o.*, p_metric
      FROM public.grants o
      WHERE o.metric_id = p_metric
        OR o.label_id = ANY (ARRAY(SELECT ml.label_id FROM public.metric_labels ml WHERE ml.metric_id = p_metric))
    ) g ON g.org_id = p.org_id AND (
      g.who_kind = 'everyone'
      OR g.person_id = p.id
      OR g.group_id IN (SELECT pg.group_id FROM public.person_groups pg WHERE pg.person_id = p_person)
    )
    WHERE p.id = p_person
      AND p.org_id = app.current_org()
      AND p.status = 'active'
      -- In asPerson, only admins may ask about someone else.
      AND (current_setting('role') = 'pulse_org' OR p.id = app.current_person() OR app.is_admin(app.current_person()))
  )
  SELECT m.reaches, m.level,
    m.who_kind || coalesce(' ' || (SELECT gr.name FROM public.groups gr WHERE gr.id = m.group_id), '')
      || coalesce(', label ' || (SELECT l.name FROM public.labels l WHERE l.id = m.label_id), ''),
    m.id
  FROM mine m
  -- Archived metrics are gone for everyone (R39). This also drops a label no metric carries.
  WHERE (SELECT am.archived_at IS NULL FROM public.metrics am WHERE am.id = m.reaches)
    -- One restricted label limits the metric to grants to named people, whichever way the grant got here.
    AND (m.who_kind = 'person' OR NOT (
      SELECT coalesce(bool_or(rl.restricted), false)
      FROM public.metric_labels rml JOIN public.labels rl ON rl.id = rml.label_id
      WHERE rml.metric_id = m.reaches
    ))
$$;

CREATE FUNCTION app.effective_level(p_person uuid, p_metric uuid) RETURNS smallint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, public, pg_temp AS $$
  -- The WHERE is for a null p_metric, which app.access takes as every metric.
  SELECT coalesce(max(a.level), 0::smallint) FROM app.access(p_person, p_metric) a WHERE a.metric_id = p_metric
$$;

-- Complete in asOrg and for admins; anyone else is told only about themselves (see app.access).
-- The Own grants naming this metric only narrow down whom to ask about; app.access decides.
CREATE FUNCTION app.metric_owners(p_metric uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, public, pg_temp AS $$
  WITH own AS (
    SELECT g.person_id, g.group_id FROM public.grants g
    WHERE g.org_id = app.current_org() AND g.level = 3 AND (g.metric_id = p_metric
      OR g.label_id IN (SELECT ml.label_id FROM public.metric_labels ml WHERE ml.metric_id = p_metric))
  ), candidates AS (
    SELECT own.person_id AS id FROM own WHERE own.person_id IS NOT NULL
    UNION
    SELECT pg.person_id FROM own JOIN public.person_groups pg ON pg.group_id = own.group_id
  )
  -- Not app.effective_level: called once per row, it would plan app.access anew each time.
  SELECT DISTINCT c.id FROM candidates c CROSS JOIN LATERAL app.access(c.id, p_metric) a WHERE a.level = 3
$$;

GRANT EXECUTE ON FUNCTION
  app.current_person(), app.current_org(), app.is_admin(uuid),
  app.access(uuid, uuid), app.effective_level(uuid, uuid), app.metric_owners(uuid)
TO pulse_user, pulse_org;

-- Creating an organization (R3)

CREATE FUNCTION app.create_org(p_name text, p_account uuid, p_time_zone text DEFAULT 'UTC') RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, public, pg_temp AS $$
DECLARE
  v_email text;
  v_name text;
  v_org uuid;
  v_person uuid;
BEGIN
  SELECT a.email, a.name INTO v_email, v_name FROM public.accounts a
    WHERE a.id = p_account AND a.email_verified_at IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'account is unknown or its email is not verified'; END IF;
  INSERT INTO public.orgs (name) VALUES (p_name) RETURNING id INTO v_org;
  INSERT INTO public.app_settings (org_id) VALUES (v_org);
  INSERT INTO public.persons (org_id, account_id, email, name, status, is_admin, time_zone)
    VALUES (v_org, p_account, v_email, v_name, 'active', true, p_time_zone) RETURNING id INTO v_person;
  INSERT INTO public.audit_log (org_id, actor_person_id, action, target, detail)
    VALUES (v_org, v_person, 'org.create', v_org::text, jsonb_build_object('name', p_name));
  RETURN v_person;
END
$$;
GRANT EXECUTE ON FUNCTION app.create_org(text, uuid, text) TO pulse_platform;

-- Triggers

-- One statement trigger covers all three, even when no row matches.
CREATE FUNCTION app.refuse_audit_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION app.refuse_audit_change();

-- app.access ignores such grants anyway; these two keep admins from making grants that do nothing.
CREATE FUNCTION app.refuse_grant_on_restricted_label() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
DECLARE
  v_restricted boolean;
BEGIN
  -- Locks the label whatever its state, so a transaction restricting it right now waits for us, or we for it.
  SELECT l.restricted INTO v_restricted FROM public.labels l WHERE l.id = NEW.label_id FOR SHARE;
  IF v_restricted THEN
    RAISE EXCEPTION 'a restricted label accepts grants to named people only' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER named_people_only BEFORE INSERT OR UPDATE ON grants
  FOR EACH ROW WHEN (NEW.who_kind <> 'person' AND NEW.label_id IS NOT NULL)
  EXECUTE FUNCTION app.refuse_grant_on_restricted_label();

CREATE FUNCTION app.refuse_restricting_shared_label() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
DECLARE
  v_grants text;
BEGIN
  SELECT string_agg(format('%s (grant %s)', coalesce('group ' || gr.name, 'everyone'), g.id), ', ') INTO v_grants
  FROM public.grants g LEFT JOIN public.groups gr ON gr.id = g.group_id
  WHERE g.label_id = NEW.id AND g.who_kind <> 'person';
  IF v_grants IS NOT NULL THEN
    RAISE EXCEPTION 'label has grants that are not to named people'
      USING ERRCODE = 'check_violation', DETAIL = v_grants;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER no_shared_grants BEFORE UPDATE ON labels
  FOR EACH ROW WHEN (NEW.restricted AND NOT OLD.restricted)
  EXECUTE FUNCTION app.refuse_restricting_shared_label();

-- The last active admin (R16). The organization is locked before any person row, so two transactions that each
-- change several people wait for one another instead of deadlocking.
CREATE FUNCTION app.lock_org() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
BEGIN
  -- NO KEY: foreign key checks on orgs need not wait for this.
  PERFORM FROM public.orgs o WHERE o.id = app.current_org() FOR NO KEY UPDATE;
  RETURN NULL;
END
$$;
CREATE TRIGGER lock_org BEFORE UPDATE OR DELETE ON persons
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_org();

-- AFTER, so one statement may hand the role from one person to another.
CREATE FUNCTION app.refuse_losing_last_admin() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.persons p WHERE p.org_id = OLD.org_id AND p.status = 'active' AND p.is_admin
  ) THEN
    RAISE EXCEPTION 'an organization needs at least one active admin' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER keep_an_admin AFTER UPDATE OR DELETE ON persons
  FOR EACH ROW WHEN (OLD.status = 'active' AND OLD.is_admin)
  EXECUTE FUNCTION app.refuse_losing_last_admin();

-- Time zones (R17). Not a CHECK on timezone(): that also accepts made-up POSIX zones such as 'Mars5'.
CREATE FUNCTION app.refuse_unknown_time_zone() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_timezone_names z WHERE z.name = NEW.time_zone) THEN
    RAISE EXCEPTION 'unknown time zone' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
-- Reading the list takes a while, so the default skips it.
CREATE TRIGGER known_time_zone BEFORE INSERT OR UPDATE OF time_zone ON persons
  FOR EACH ROW WHEN (NEW.time_zone <> 'UTC') EXECUTE FUNCTION app.refuse_unknown_time_zone();
CREATE TRIGGER known_time_zone BEFORE INSERT OR UPDATE OF time_zone ON metrics
  FOR EACH ROW WHEN (NEW.time_zone <> 'UTC') EXECUTE FUNCTION app.refuse_unknown_time_zone();

-- Row security

-- For migrations: every table with org_id goes through this.
CREATE PROCEDURE app.protect(VARIADIC p_tables regclass[])
LANGUAGE plpgsql SET search_path = app, public, pg_temp AS $$
DECLARE
  t regclass;
BEGIN
  FOREACH t IN ARRAY p_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY org ON %s TO pulse_org
      USING (org_id = (SELECT app.current_org())) WITH CHECK (org_id = (SELECT app.current_org()))', t);
  END LOOP;
END
$$;

CALL app.protect('persons', 'groups', 'person_groups', 'metrics', 'labels', 'metric_labels', 'grants',
  'audit_log', 'app_settings');
GRANT SELECT, INSERT, UPDATE, DELETE ON persons, groups, person_groups, metrics, labels, metric_labels, grants
  TO pulse_org;
GRANT SELECT, UPDATE ON app_settings TO pulse_org;
-- Insert by column: the database sets the time, so an entry cannot be backdated.
GRANT SELECT, INSERT (org_id, actor_person_id, action, target, detail) ON audit_log TO pulse_org;

ALTER TABLE orgs ENABLE ROW LEVEL SECURITY;
CREATE POLICY org ON orgs TO pulse_org
  USING (id = (SELECT app.current_org())) WITH CHECK (id = (SELECT app.current_org()));
GRANT SELECT, UPDATE (name) ON orgs TO pulse_org;

-- pulse_user only ever gets SELECT. (SELECT f()) and IN (SELECT ...) run the function once per query, not per row.
CREATE POLICY own ON orgs FOR SELECT TO pulse_user USING (id = (SELECT app.current_org()));
GRANT SELECT ON orgs TO pulse_user;

CREATE POLICY self_or_admin ON persons FOR SELECT TO pulse_user USING (
  org_id = (SELECT app.current_org())
  AND (id = (SELECT app.current_person()) OR (SELECT app.is_admin(app.current_person())))
);
-- All but invite_token_hash.
GRANT SELECT (id, org_id, account_id, email, name, status, is_admin, invite_expires_at, time_zone, digest_time,
  created_at) ON persons TO pulse_user;

CREATE POLICY admin ON groups FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND (SELECT app.is_admin(app.current_person())));
CREATE POLICY admin ON person_groups FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND (SELECT app.is_admin(app.current_person())));
CREATE POLICY admin ON grants FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND (SELECT app.is_admin(app.current_person())));
CREATE POLICY admin ON audit_log FOR SELECT TO pulse_user
  USING (org_id = (SELECT app.current_org()) AND (SELECT app.is_admin(app.current_person())));

CREATE POLICY granted ON metrics FOR SELECT TO pulse_user
  USING (id IN (SELECT a.metric_id FROM app.access(app.current_person()) a));
CREATE POLICY granted ON metric_labels FOR SELECT TO pulse_user
  USING (metric_id IN (SELECT a.metric_id FROM app.access(app.current_person()) a));
-- metric_labels is itself filtered here, so this shows the labels of visible metrics.
CREATE POLICY granted_or_admin ON labels FOR SELECT TO pulse_user USING (
  org_id = (SELECT app.current_org())
  AND ((SELECT app.is_admin(app.current_person())) OR id IN (SELECT ml.label_id FROM public.metric_labels ml))
);
GRANT SELECT ON groups, person_groups, grants, audit_log, metrics, metric_labels, labels TO pulse_user;

-- pulse_platform (R2, R11): all organizations' rows, but only the columns that route work.
GRANT SELECT, INSERT, UPDATE, DELETE ON accounts, account_tokens, sessions TO pulse_platform;
GRANT SELECT, INSERT, DELETE ON auth_attempts TO pulse_platform; -- counted and pruned, never edited
CREATE POLICY routing ON orgs FOR SELECT TO pulse_platform USING (true);
CREATE POLICY routing ON persons FOR SELECT TO pulse_platform USING (true);
CREATE POLICY routing ON metrics FOR SELECT TO pulse_platform USING (true);
GRANT SELECT (id) ON orgs TO pulse_platform;
GRANT SELECT (id, org_id, account_id, email, status, invite_token_hash, invite_expires_at, time_zone, digest_time)
  ON persons TO pulse_platform;
GRANT SELECT (id, org_id) ON metrics TO pulse_platform;
