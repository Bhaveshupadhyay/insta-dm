-- migrations/0011_daily_usage.sql on Postgres: what each account used today of what
-- costs us money. Outlives a disconnect, so reconnecting doesn't reset the limit;
-- the daily cron deletes old days.
CREATE TABLE daily_usage (
  ig_user_id text NOT NULL,
  what       text NOT NULL,     -- analyses | tries
  day        text NOT NULL,     -- YYYY-MM-DD, UTC
  used       integer NOT NULL,
  PRIMARY KEY (ig_user_id, what, day)
);

ALTER TABLE daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE daily_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY every_account ON daily_usage TO insta_app, insta_migrator USING (true) WITH CHECK (true);
CREATE POLICY own_rows ON daily_usage TO insta_api USING (ig_user_id = app_account());
GRANT SELECT, INSERT, UPDATE ON daily_usage TO insta_api;
