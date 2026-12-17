-- migrations/0006_accounts.sql on Postgres: Instagram professional accounts
-- connected through Instagram Login (/connect, src/onboarding.ts).
CREATE TABLE accounts (
  ig_user_id          text PRIMARY KEY,
  app_user_id         text,
  username            text NOT NULL,
  name                text,
  account_type        text,
  profile_picture_url text,
  access_token        text NOT NULL,      -- long-lived (60 days)
  token_expires_at    bigint,             -- ms since epoch
  permissions         text,
  webhooks_subscribed integer NOT NULL DEFAULT 0,
  connected_at        bigint NOT NULL,
  updated_at          bigint NOT NULL
);
CREATE INDEX idx_accounts_app_user ON accounts(app_user_id);
