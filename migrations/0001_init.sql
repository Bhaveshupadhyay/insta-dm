-- One row per Reel the automation runs on
CREATE TABLE reels (
  media_id          TEXT PRIMARY KEY,
  title             TEXT,
  keywords          TEXT NOT NULL,        -- JSON array, e.g. ["link","details","guide"]
  dm_template       TEXT NOT NULL,        -- fixed text with your link; never AI-written
  faq               TEXT,                 -- optional JSON: facts Gemma may use to answer questions
  public_reply_rate REAL DEFAULT 1.0,     -- 0..1, share of comments that get a public reply
  enabled           INTEGER DEFAULT 1,
  created_at        INTEGER NOT NULL
);

-- One row per comment seen (the claim + state machine)
CREATE TABLE comments (
  comment_id    TEXT PRIMARY KEY,         -- unique = idempotency key
  media_id      TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  username      TEXT,
  text          TEXT,
  commented_at  INTEGER NOT NULL,
  label         TEXT,                     -- wants_link | question | spam | other | review
  confidence    REAL,
  label_source  TEXT,                     -- keyword | decisions | fallback
  dm_status     TEXT NOT NULL DEFAULT 'pending',
      -- pending | sending | sent | skipped | duplicate_user | failed | expired | review
  dm_sent_at    INTEGER,
  reply_status  TEXT NOT NULL DEFAULT 'pending',
      -- pending | queued | sent | skipped | failed
  reply_text    TEXT,
  attempts      INTEGER DEFAULT 0,
  last_error    TEXT,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_comments_dm_sent_at ON comments(dm_sent_at);
CREATE INDEX idx_comments_status     ON comments(dm_status, updated_at);
CREATE INDEX idx_comments_media      ON comments(media_id, commented_at);

-- One DM per user per Reel
CREATE TABLE dm_recipients (
  media_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  sent_at    INTEGER NOT NULL,
  PRIMARY KEY (media_id, user_id)
);
