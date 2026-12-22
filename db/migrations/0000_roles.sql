-- Roles belong to the whole cluster, so another database may be creating them right now.
-- Each step runs only if still needed, and the block is retried when it loses that race.
DO $$
DECLARE
  r text;
BEGIN
  FOR attempt IN 1..20 LOOP
    BEGIN
      FOREACH r IN ARRAY ARRAY['pulse_app', 'pulse_user', 'pulse_org', 'pulse_platform'] LOOP
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
          EXECUTE format('CREATE ROLE %I NOLOGIN', r);
        END IF;
      END LOOP;

      -- No password here: each environment sets its own.
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'pulse_app' AND (rolinherit OR NOT rolcanlogin)) THEN
        ALTER ROLE pulse_app LOGIN NOINHERIT;
      END IF;

      FOREACH r IN ARRAY ARRAY['pulse_user', 'pulse_org', 'pulse_platform'] LOOP
        IF NOT EXISTS (
          SELECT FROM pg_auth_members
          WHERE roleid = r::regrole AND member = 'pulse_app'::regrole AND set_option AND NOT inherit_option
        ) THEN
          EXECUTE format('GRANT %I TO pulse_app WITH INHERIT FALSE, SET TRUE', r);
        END IF;
      END LOOP;
      RETURN;
    EXCEPTION WHEN unique_violation OR duplicate_object OR internal_error THEN
      -- internal_error covers "tuple concurrently updated"
      IF attempt = 20 THEN RAISE; END IF;
      PERFORM pg_sleep(0.05 * random() * attempt);
    END;
  END LOOP;
END
$$;

-- A role that already existed may carry rights that bypass the policies.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_roles
    WHERE rolname IN ('pulse_app', 'pulse_user', 'pulse_org', 'pulse_platform') AND (rolsuper OR rolbypassrls)
  ) OR EXISTS (
    SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
    WHERE r.rolname IN ('pulse_user', 'pulse_org', 'pulse_platform')
  ) THEN
    RAISE EXCEPTION 'unsafe role: a pulse_* role is superuser, has BYPASSRLS or is a member of another role';
  END IF;
END
$$;
