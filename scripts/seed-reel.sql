-- Add a Reel to track (replace the values), then:
--   npx wrangler d1 execute insta-dm --local  --file scripts/seed-reel.sql
--   npx wrangler d1 execute insta-dm --remote --file scripts/seed-reel.sql
-- Prefer POST /admin/reels (see README); this is for local development.
INSERT INTO reels (media_id, title, keywords, dm_template, enabled, created_at)
VALUES (
  'REPLACE_WITH_MEDIA_ID',
  'My Reel',
  '["link","details","guide"]',
  'Hey! Here is the link you asked for: https://example.com',
  1,
  unixepoch() * 1000
)
ON CONFLICT(media_id) DO UPDATE SET
  title = excluded.title, keywords = excluded.keywords,
  dm_template = excluded.dm_template, enabled = 1;
