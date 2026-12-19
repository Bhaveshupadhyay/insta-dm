-- Meta App Review (docs/APP_REVIEW.md).

-- "Sent automatically" under every DM (src/dm-text.ts). 1 = on; the creator can turn it off.
ALTER TABLE accounts ADD COLUMN dm_footer INTEGER NOT NULL DEFAULT 1;

-- The nightly job that erases comments after 90 days (src/retention.ts) sets user_id to ''.
CREATE INDEX idx_comments_to_erase ON comments(commented_at) WHERE user_id <> '';

-- When the oldest comment a summary retells was written: the summary goes with it.
-- 0 = unknown (saved before this), so the first night deletes those. They are made again when needed.
ALTER TABLE threads ADD COLUMN oldest_at INTEGER NOT NULL DEFAULT 0;
