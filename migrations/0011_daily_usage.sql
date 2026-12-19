-- What each account used today of what costs us money: Reel analyses and "Try it"
-- (src/dashboard.ts, spend). In the database and not in KV, so that requests at the
-- same time can't all pass the limit. Outlives a disconnect, so reconnecting doesn't
-- reset the limit; the daily cron deletes old days.
CREATE TABLE daily_usage (
  ig_user_id TEXT NOT NULL,
  what       TEXT NOT NULL,     -- analyses | tries
  day        TEXT NOT NULL,     -- YYYY-MM-DD, UTC
  used       INTEGER NOT NULL,
  PRIMARY KEY (ig_user_id, what, day)
);
