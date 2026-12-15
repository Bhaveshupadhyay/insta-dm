-- Reply threads: replies to a comment, and replies to those replies, all hang
-- under one top-level comment (Instagram threads are one level deep).

-- The top-level comment this comment replies to; NULL for a top-level comment.
ALTER TABLE comments ADD COLUMN parent_id TEXT;
CREATE INDEX idx_comments_parent ON comments(parent_id);

-- Most replies the bot posts under one top-level comment, counting its reply
-- to the comment itself. NULL = the MAX_THREAD_REPLIES default (3).
ALTER TABLE reels ADD COLUMN max_thread_replies INTEGER;

-- A long thread's older messages, summarized so the reply prompt stays small
-- (src/thread.ts). The summary is updated only when the messages after it
-- outgrow the budget again, not on every reply.
CREATE TABLE threads (
  root_comment_id  TEXT PRIMARY KEY,
  media_id         TEXT NOT NULL,
  summary          TEXT NOT NULL,
  -- the newest message the summary covers: its time (ms) and id
  summary_through  INTEGER NOT NULL,
  through_id       TEXT,
  summarized_count INTEGER NOT NULL,   -- messages the summary covers, for logs
  updated_at       INTEGER NOT NULL
);
