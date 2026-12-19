-- migrations/0012_app_review.sql on Postgres.

-- "Sent automatically" under every DM (src/dm-text.ts). 1 = on; the creator can turn it off.
ALTER TABLE accounts ADD COLUMN dm_footer integer NOT NULL DEFAULT 1;
GRANT SELECT (dm_footer), UPDATE (dm_footer) ON accounts TO insta_api;

-- The nightly job that erases comments after 90 days (src/retention.ts) sets user_id to ''.
CREATE INDEX idx_comments_to_erase ON comments(commented_at) WHERE user_id <> '';
