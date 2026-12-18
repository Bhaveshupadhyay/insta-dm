#!/bin/bash
# pgBackRest jobs for the VPS (section 1.5 of docs/PRODUCT_PLAN.md). Run from
# the host's crontab (see docs/VPS_RUNBOOK.md):
#   deploy/backup.sh stanza-create   once, after the first start
#   deploy/backup.sh full            weekly
#   deploy/backup.sh diff            daily
#   deploy/backup.sh check           is WAL reaching the repository?
#   deploy/backup.sh info            list backups
# A failure alerts Slack/Telegram with the settings in deploy/app.env.
set -uo pipefail
cd "$(dirname "$0")"
action="${1:-diff}"

pgbr() { docker compose exec -T -u postgres postgres pgbackrest --stanza=main "$@"; }

setting() { grep -E "^$1=" app.env 2>/dev/null | head -1 | cut -d= -f2- | sed 's/[[:space:]]*#.*$//'; }

alert() {
  local text="insta-dm backup: $1 on $(hostname)"
  local slack tg_token tg_chat
  slack="$(setting SLACK_WEBHOOK_URL)"
  tg_token="$(setting TELEGRAM_BOT_TOKEN)"
  tg_chat="$(setting TELEGRAM_CHAT_ID)"
  if [ -n "$slack" ]; then
    curl -fsS -m 10 -H 'content-type: application/json' --data "{\"text\": \":rotating_light: $text\"}" "$slack" >/dev/null || true
  fi
  if [ -n "$tg_token" ] && [ -n "$tg_chat" ]; then
    curl -fsS -m 10 --data-urlencode "chat_id=$tg_chat" --data-urlencode "text=🚨 $text" \
      "https://api.telegram.org/bot$tg_token/sendMessage" >/dev/null || true
  fi
  echo "$text" >&2
}

case "$action" in
  stanza-create) pgbr stanza-create && pgbr check ;;
  check) pgbr check ;;
  info) pgbr info ;;
  full | diff | incr) pgbr check && pgbr --type="$action" backup && pgbr info ;;
  *) echo "usage: $0 stanza-create|full|diff|incr|check|info" >&2; exit 2 ;;
esac
status=$?
[ $status -eq 0 ] || alert "'$action' failed (exit $status)"
exit $status
