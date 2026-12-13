-- Sign-in is by invitation while this is a test. Supabase Auth calls this
-- before creating any new user and refuses anyone not on the list.
CREATE TABLE IF NOT EXISTS allowed_email (
  email    TEXT PRIMARY KEY,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE allowed_email ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON allowed_email FROM anon, authenticated, public;

CREATE OR REPLACE FUNCTION before_user_created(event jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM allowed_email WHERE email = lower(event->'user'->>'email')) THEN
    RETURN '{}'::jsonb;
  END IF;
  RETURN jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'That address has not been invited yet.'));
END $$;
REVOKE ALL ON FUNCTION before_user_created(jsonb) FROM anon, authenticated, public;
GRANT EXECUTE ON FUNCTION before_user_created(jsonb) TO supabase_auth_admin;
