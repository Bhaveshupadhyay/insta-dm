#!/bin/bash
# Writes /etc/pgbackrest/pgbackrest.conf from the PGBR_* variables, then hands
# over to the stock postgres entrypoint.
#   PGBR_REPO_TYPE=s3     Cloudflare R2 (production)
#   PGBR_REPO_TYPE=posix  a mounted directory (local testing)
#   PGBR_REPO_TYPE=none   no backups: WAL isn't archived (never in production)
set -euo pipefail

conf=/etc/pgbackrest/pgbackrest.conf
type="${PGBR_REPO_TYPE:-none}"
if [ "$type" != "none" ]; then
  : "${PGBR_CIPHER_PASS:?set PGBR_CIPHER_PASS (encrypts the backups; keep a copy outside the VPS)}"
  {
    echo "[global]"
    echo "repo1-type=$type"
    echo "repo1-path=${PGBR_REPO_PATH:-/pgbackrest}"
    echo "repo1-retention-full=${PGBR_RETENTION_FULL:-2}"
    echo "repo1-cipher-type=aes-256-cbc"
    echo "repo1-cipher-pass=$PGBR_CIPHER_PASS"
    if [ "$type" = "s3" ]; then
      : "${PGBR_S3_ENDPOINT:?}" "${PGBR_S3_BUCKET:?}" "${PGBR_S3_KEY:?}" "${PGBR_S3_KEY_SECRET:?}"
      echo "repo1-s3-endpoint=$PGBR_S3_ENDPOINT"
      echo "repo1-s3-bucket=$PGBR_S3_BUCKET"
      echo "repo1-s3-region=auto"
      echo "repo1-s3-uri-style=path"
      echo "repo1-s3-key=$PGBR_S3_KEY"
      echo "repo1-s3-key-secret=$PGBR_S3_KEY_SECRET"
    fi
    echo "process-max=2"
    echo "compress-type=zst"
    echo "start-fast=y"
    echo "archive-async=y"
    echo "spool-path=/var/spool/pgbackrest"
    echo "log-level-console=info"
    echo "log-level-file=detail"
    echo
    echo "[main]"
    echo "pg1-path=${PGDATA}"
  } > "$conf"
  chown postgres:postgres "$conf"
  chmod 600 "$conf"
else
  rm -f "$conf"
  echo "WARNING: PGBR_REPO_TYPE=none: WAL is not archived and there are no backups." >&2
fi
exec docker-entrypoint.sh "$@"
