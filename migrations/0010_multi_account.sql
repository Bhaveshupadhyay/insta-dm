-- Comments of every connected account (docs/PRODUCT_PLAN.md, 4.2).

-- What Meta answered, when a token error paused the account (paused_by = 'token').
-- accounts.access_token is encrypted from now on (src/token-crypto.ts); the
-- reconciler encrypts the tokens saved before.
ALTER TABLE accounts ADD COLUMN pause_reason TEXT;
