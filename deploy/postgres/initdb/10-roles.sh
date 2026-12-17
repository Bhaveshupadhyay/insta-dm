#!/bin/bash
# Runs once, when the data directory is first created. Makes the two roles of
# section 1.5: insta_migrator owns the schema and runs migrations; insta_app is
# what the api and worker connect as (no DDL, no superuser).
set -euo pipefail
: "${MIGRATOR_PASSWORD:?set MIGRATOR_PASSWORD}"
: "${APP_PASSWORD:?set APP_PASSWORD}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v dbname="$POSTGRES_DB" -v migrator_pw="$MIGRATOR_PASSWORD" -v app_pw="$APP_PASSWORD" <<'SQL'
CREATE ROLE insta_migrator LOGIN PASSWORD :'migrator_pw';
CREATE ROLE insta_app LOGIN PASSWORD :'app_pw';
ALTER ROLE insta_app SET statement_timeout = '30s';
ALTER ROLE insta_app SET idle_in_transaction_session_timeout = '60s';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO insta_migrator;
GRANT USAGE ON SCHEMA public TO insta_app;
GRANT CREATE ON DATABASE :"dbname" TO insta_migrator;
ALTER DEFAULT PRIVILEGES FOR ROLE insta_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO insta_app;
ALTER DEFAULT PRIVILEGES FOR ROLE insta_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO insta_app;
SQL
