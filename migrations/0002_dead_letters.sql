-- Messages that ran out of retries. The DLQ consumers copy them here so the
-- daily summary can count them and /admin/replay-dlq (Phase 6) can requeue them.
CREATE TABLE dead_letters (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  queue        TEXT NOT NULL,       -- comments-dlq | replies-dlq
  comment_id   TEXT,
  body         TEXT NOT NULL,       -- original message body (JSON)
  attempts     INTEGER,
  received_at  INTEGER NOT NULL,
  replayed_at  INTEGER
);
CREATE INDEX idx_dead_letters_open ON dead_letters(replayed_at, received_at);
