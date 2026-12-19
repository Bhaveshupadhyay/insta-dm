-- Erase one commenter's data at their request (docs/VPS_RUNBOOK.md).
--   name: their username without the @.  id: their Instagram user ID, or '' when not known.
-- Erases by ID, because comments from before they changed their username have the old one.
-- With an ID the name isn't used. A name that several people have had erases nothing.
\set ON_ERROR_STOP on
BEGIN;

CREATE TEMP TABLE person ON COMMIT DROP AS
  SELECT :'id' AS user_id WHERE :'id' <> ''
  UNION SELECT user_id FROM comments
    WHERE :'id' = '' AND LOWER(username) = LOWER(:'name') AND user_id <> ''
  UNION SELECT body::jsonb ->> 'user_id' FROM dead_letters
    WHERE :'id' = '' AND LOWER(body::jsonb ->> 'username') = LOWER(:'name') AND body::jsonb ->> 'user_id' <> '';

SELECT COUNT(*) > 1 AS ambiguous FROM person \gset
\if :ambiguous
  \echo 'NOTHING ERASED: several people have used this username. Find out who asks, and run this again with their ID.'
  -- 0 comments: known from a dead letter only.
  SELECT p.user_id, STRING_AGG(DISTINCT c.username, ', ') AS usernames, COUNT(c.comment_id) AS comments, TO_TIMESTAMP(MAX(c.commented_at) / 1000) AS last_comment
    FROM person p LEFT JOIN comments c ON c.user_id = p.user_id GROUP BY p.user_id ORDER BY p.user_id;
  ROLLBACK;
  \quit
\endif

CREATE TEMP TABLE theirs ON COMMIT DROP AS
  SELECT comment_id FROM comments WHERE user_id IN (SELECT user_id FROM person);

SELECT (SELECT COUNT(*) FROM person) AS people, (SELECT COUNT(*) FROM theirs) AS comments;

-- The copies first: they are found by what the last statement erases.
DELETE FROM dead_letters
  WHERE comment_id IN (SELECT comment_id FROM theirs)
     OR body::jsonb ->> 'user_id' IN (SELECT user_id FROM person);
-- All of them: a summary can retell a comment we read from Instagram and never stored,
-- so we can't tell which ones do. They are made again when a reply needs one.
DELETE FROM threads;
UPDATE comments SET user_id = '', username = NULL, text = NULL, reply_text = NULL
  WHERE comment_id IN (SELECT comment_id FROM theirs);

COMMIT;
