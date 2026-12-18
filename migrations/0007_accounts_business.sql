-- Instagram API with Unified Login: the token belongs to the creator's business portfolio.
-- Its ID is needed to manage or refresh that token (Business Integration System User Access
-- Token Management API). app_user_id now holds /me's id for the token (the business
-- integration system user); access_token never expires with our login configuration, so
-- token_expires_at stays NULL.
ALTER TABLE accounts ADD COLUMN client_business_id TEXT;
