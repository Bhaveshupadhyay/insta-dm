-- Erase one commenter's data at their request (docs/VPS_RUNBOOK.md).
--   name: their username without the @.  id: their Instagram user ID, or '' when not known.
-- By ID, because comments from before they changed their username have the old one.
\set ON_ERROR_STOP on
BEGIN;

CREATE TEMP TABLE person ON COMMIT DROP AS
  SELECT :'id' AS user_id WHERE :'id' <> ''
  UNION SELECT user_id FROM comments WHERE LOWER(username) = LOWER(:'name') AND user_id <> ''
  UNION SELECT body::jsonb ->> 'user_id' FROM dead_letters WHERE LOWER(body::jsonb ->> 'username') = LOWER(:'name') AND body::jsonb ->> 'user_id' <> '';

CREATE TEMP TABLE theirs ON COMMIT DROP AS
  SELECT comment_id, COALESCE(parent_id, comment_id) AS root_id FROM comments
  WHERE user_id IN (SELECT user_id FROM person) OR LOWER(username) = LOWER(:'name');

SELECT (SELECT COUNT(*) FROM person) AS people, (SELECT COUNT(*) FROM theirs) AS comments;

-- The copies first: they are found by what the last statement erases.
DELETE FROM dead_letters
  WHERE comment_id IN (SELECT comment_id FROM theirs)
     OR body::jsonb ->> 'user_id' IN (SELECT user_id FROM person)
     OR LOWER(body::jsonb ->> 'username') = LOWER(:'name');
DELETE FROM threads WHERE root_comment_id IN (SELECT root_id FROM theirs);
UPDATE comments SET user_id = '', username = NULL, text = NULL, reply_text = NULL
  WHERE comment_id IN (SELECT comment_id FROM theirs);

COMMIT;
