-- Dashboard (docs/PRODUCT_PLAN.md, 5.3): whose Reel it is, what a creator can
-- set for their account, and a record of what they changed.

-- NULL: the server's own account (IG_USER_ID), as every Reel so far. Comments,
-- DM recipients, threads and CTAs belong to the owner of their media_id.
ALTER TABLE reels ADD COLUMN ig_user_id TEXT;
CREATE INDEX idx_reels_owner ON reels(ig_user_id, posted_at);

ALTER TABLE accounts ADD COLUMN voice TEXT;            -- JSON, Voice in src/voice.ts; NULL = not chosen yet
ALTER TABLE accounts ADD COLUMN dm_per_hour INTEGER;   -- NULL = the server's DM_PER_HOUR
ALTER TABLE accounts ADD COLUMN paused_at INTEGER;     -- ms since epoch; NULL = running
ALTER TABLE accounts ADD COLUMN paused_by TEXT;        -- creator | operator

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ig_user_id TEXT NOT NULL,
  actor      TEXT NOT NULL,   -- creator | operator
  action     TEXT NOT NULL,
  detail     TEXT,            -- JSON
  at         INTEGER NOT NULL
);
CREATE INDEX idx_audit_log_account ON audit_log(ig_user_id, at);
