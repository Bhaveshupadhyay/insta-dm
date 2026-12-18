-- migrations/0007_accounts_business.sql on Postgres: the business portfolio a Unified Login token belongs to.
ALTER TABLE accounts ADD COLUMN client_business_id text;
