-- migrations/0010_multi_account.sql on Postgres, and row-level security (section
-- 1.5 of docs/PRODUCT_PLAN.md).
--
-- Roles: insta_migrator owns the tables. insta_app (webhook, worker, login,
-- /admin) works across accounts by design. insta_api can't log in: the dashboard
-- switches to it for each request's transaction (server/d1.ts, tenantD1) and then
-- sees only the rows of the account in app.account_id. Without that setting it
-- sees nothing. A table it has no grant on, such as kv, stays closed to it.

ALTER TABLE accounts ADD COLUMN pause_reason text;  -- what Meta answered; paused_by = 'token'

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'insta_api') THEN
    RAISE EXCEPTION 'the role insta_api is missing: create it once, as the superuser (docs/VPS_RUNBOOK.md, "Upgrading to several accounts")';
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO insta_api;

-- NULL, which no row matches, when the setting is missing or left empty by an earlier transaction.
CREATE FUNCTION app_account() RETURNS text LANGUAGE sql STABLE
  RETURN NULLIF(current_setting('app.account_id', true), '');
-- The server's own account: the owner of the Reels with no ig_user_id.
CREATE FUNCTION app_own_account() RETURNS text LANGUAGE sql STABLE
  RETURN NULLIF(current_setting('app.own_account_id', true), '');

-- FORCE: the owner goes through the policies too.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounts', 'reels', 'comments', 'dm_recipients', 'threads', 'ctas', 'audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY every_account ON %I TO insta_app, insta_migrator USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

CREATE POLICY own_rows ON accounts  TO insta_api USING (ig_user_id = app_account());
CREATE POLICY own_rows ON audit_log TO insta_api USING (ig_user_id = app_account());
CREATE POLICY own_rows ON reels     TO insta_api USING (COALESCE(ig_user_id, app_own_account()) = app_account());
-- These belong to their Reel's owner; the policy on reels applies inside the subquery.
CREATE POLICY own_rows ON comments      TO insta_api USING (EXISTS (SELECT 1 FROM reels r WHERE r.media_id = comments.media_id));
CREATE POLICY own_rows ON ctas          TO insta_api USING (EXISTS (SELECT 1 FROM reels r WHERE r.media_id = ctas.media_id));
CREATE POLICY own_rows ON threads       TO insta_api USING (EXISTS (SELECT 1 FROM reels r WHERE r.media_id = threads.media_id));
CREATE POLICY own_rows ON dm_recipients TO insta_api USING (EXISTS (SELECT 1 FROM reels r WHERE r.media_id = dm_recipients.media_id));

-- Only what the dashboard's routes do. No access_token: it can't even be read.
GRANT SELECT (ig_user_id, username, name, profile_picture_url, webhooks_subscribed, connected_at, updated_at, voice, dm_per_hour, paused_at, paused_by, pause_reason) ON accounts TO insta_api;
GRANT UPDATE (voice, dm_per_hour, paused_at, paused_by, pause_reason, updated_at) ON accounts TO insta_api;
GRANT SELECT, UPDATE ON reels TO insta_api;
GRANT SELECT ON comments TO insta_api;
GRANT SELECT, INSERT, UPDATE ON ctas TO insta_api;
GRANT INSERT ON audit_log TO insta_api;
