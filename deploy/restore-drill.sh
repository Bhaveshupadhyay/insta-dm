#!/bin/bash
# Restore drill (section 1.5): restore the latest backup plus archived WAL from
# the repository into a throwaway container, start it, and compare it with the
# live database. Touches nothing live. Run monthly, and once before the pilot:
#   deploy/restore-drill.sh
# The data-loss window it prints should be minutes (archive_timeout is 5 min).
set -euo pipefail
cd "$(dirname "$0")"

project="${COMPOSE_PROJECT_NAME:-insta-dm}"
image="insta-dm-postgres"
volume="${project}_restore-drill-$(date +%s)"
repo_type="$(grep -E '^PGBR_REPO_TYPE=' postgres.env | cut -d= -f2 | sed 's/[[:space:]]*#.*$//')"
repo_path="$(grep -E '^PGBR_REPO_PATH=' postgres.env | cut -d= -f2 | sed 's/[[:space:]]*#.*$//')"
extra=()
# A posix repository (local testing) is a volume the live container writes to.
if [ "$repo_type" = "posix" ]; then extra=(-v "${project}_pgbackrest-repo:${repo_path}"); fi
if [ "$repo_type" = "none" ] || [ -z "$repo_type" ]; then echo "PGBR_REPO_TYPE is none: there are no backups to restore" >&2; exit 1; fi

query='SELECT (SELECT count(*) FROM comments) AS comments,
              (SELECT count(*) FROM reels) AS reels,
              (SELECT count(*) FROM dm_recipients) AS dm_recipients,
              (SELECT coalesce(max(updated_at), 0) FROM comments) AS newest_ms'

cleanup() { docker volume rm -f "$volume" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "== restoring into a throwaway container (volume $volume)"
restored="$(docker run --rm --env-file postgres.env -v "$volume:/var/lib/postgresql" ${extra[@]+"${extra[@]}"} "$image" bash -c '
  set -e
  mkdir -p "$PGDATA" && chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"
  su postgres -c "pgbackrest --stanza=main --archive-mode=off restore" >&2
  su postgres -c "pg_ctl -D \"$PGDATA\" -o \"-c archive_mode=off -c shared_buffers=128MB -c listen_addresses=\" -w -t 900 start" >&2
  for i in $(seq 1 900); do
    [ "$(su postgres -c "psql -d insta -tAc \"SELECT pg_is_in_recovery()\"")" = "f" ] && break
    sleep 1
  done
  su postgres -c "psql -d insta -tA -F \" \" -c \"'"$query"'\""
  su postgres -c "pg_ctl -D \"$PGDATA\" -m fast stop" >&2
')"
live="$(docker compose exec -T -u postgres postgres psql -d insta -tA -F ' ' -c "$query")"

read -r r_comments r_reels r_recipients r_newest <<<"$restored"
read -r l_comments l_reels l_recipients l_newest <<<"$live"
echo "== restored: comments=$r_comments reels=$r_reels dm_recipients=$r_recipients"
echo "== live:     comments=$l_comments reels=$l_reels dm_recipients=$l_recipients"
lag_s=$(( (l_newest - r_newest) / 1000 ))
echo "== newest change missing from the restore: ${lag_s}s"
if [ -z "$r_comments" ]; then echo "RESTORE DRILL FAILED: no data" >&2; exit 1; fi
echo "restore drill OK"
