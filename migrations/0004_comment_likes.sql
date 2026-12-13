-- Liking comments from your account (src/likes.ts).
-- like_score: the Decisions API's probability that this is a comment to like.
-- like_status: NULL (not decided) | queued | queue_failed | liked | dry_run | skipped | failed
ALTER TABLE comments ADD COLUMN like_score REAL;
ALTER TABLE comments ADD COLUMN like_status TEXT;
