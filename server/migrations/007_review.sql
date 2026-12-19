-- The Review page (docs/PRODUCT_PLAN.md, 5.3): a creator decides about a comment
-- we weren't sure of. No change to the tables, so migrations/ (D1) has no such file.

-- Only what a decision writes, and only on the account's own rows (own_rows, 006).
GRANT UPDATE (dm_status, reply_status, label, label_source, confidence, last_error, updated_at) ON comments TO insta_api;
-- To leave out people who already got this Reel's DM.
GRANT SELECT (media_id, user_id) ON dm_recipients TO insta_api;
