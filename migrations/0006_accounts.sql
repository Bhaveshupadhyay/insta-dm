-- Instagram professional accounts connected through Instagram Login (/connect).
-- One row per account; connecting again updates it. Disconnecting, or Meta's
-- deauthorize / data deletion callbacks, delete the row.
CREATE TABLE accounts (
  ig_user_id          TEXT PRIMARY KEY,   -- the professional account's ID (what webhooks name)
  app_user_id         TEXT,               -- the app-scoped ID from the token exchange (signed_request user_id)
  username            TEXT NOT NULL,
  name                TEXT,
  account_type        TEXT,               -- BUSINESS | MEDIA_CREATOR
  profile_picture_url TEXT,
  access_token        TEXT NOT NULL,      -- long-lived (60 days)
  token_expires_at    INTEGER,            -- ms since epoch
  permissions         TEXT,               -- comma-separated scopes the owner granted
  webhooks_subscribed INTEGER NOT NULL DEFAULT 0,
  connected_at        INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX idx_accounts_app_user ON accounts(app_user_id);
