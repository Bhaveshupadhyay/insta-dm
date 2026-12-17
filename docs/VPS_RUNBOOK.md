# Running insta-dm on the VPS (phase 1)

Phase 1 of [PRODUCT_PLAN.md](PRODUCT_PLAN.md): the same single-account bot, on a Hostinger VPS with Postgres 18, pg-boss and pgBackRest instead of D1, KV and Queues. The code in `src/` is shared: the Worker keeps running unchanged until cutover.

```
Meta ─▶ Cloudflare (DNS + Tunnel) ─▶ api ──┐
                                           ├─▶ postgres (insta_app role) ─▶ pgBackRest ─▶ R2
                                  worker ──┘     pg-boss queues + cron
```

| Container | Runs | Memory |
|---|---|---|
| `postgres` | Postgres 18 + pgBackRest (WAL to R2) | `shared_buffers` 2 GB, limit 4 GB, protected from the OOM killer |
| `migrate` | schema, pg-boss, grants, then exits | — |
| `api` | `/webhook`, `/admin/*`, `/health` on :8787 | 1 GB |
| `worker` | queue consumers (`comments-in`, `public-replies`, DLQs) + the three crons | 1.5 GB |
| `cloudflared` | Cloudflare Tunnel (profile `tunnel`) | 256 MB |

## 1. Prepare the VPS (once)

Ubuntu 24.04 on a KVM 2 (2 vCPU, 8 GB, 100 GB NVMe).

```bash
# a user for the app, ssh keys only
adduser --disabled-password insta && usermod -aG sudo insta
# firewall: ssh only; the app is reached through the tunnel
ufw default deny incoming && ufw allow OpenSSH && ufw enable
apt-get update && apt-get install -y unattended-upgrades git curl
# Docker Engine + compose plugin: https://docs.docker.com/engine/install/ubuntu/
usermod -aG docker insta
# 2 GB swap, used only under pressure (section 1.5)
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/99-swappiness.conf && sysctl --system
```

Docker publishes ports past `ufw`; the compose file binds the api to `127.0.0.1` only, and nothing else is published.

## 2. Cloudflare (once)

- **R2**: create bucket `insta-dm-backups`, then an R2 API token with *Object Read & Write* on that bucket only. Note the account's S3 endpoint (`<account-id>.r2.cloudflarestorage.com`).
- **Tunnel**: Zero Trust → Networks → Tunnels → create a tunnel (Docker), copy its token. Add a public hostname, e.g. `ig.<your-domain>`, service `http://api:8787`.

## 3. Configure

```bash
git clone <repo> ~/insta-dm && cd ~/insta-dm/deploy
for f in .env postgres.env migrate.env app.env; do cp "$f.example" "$f"; done
chmod 600 .env postgres.env migrate.env app.env
```

- `postgres.env`: three different passwords (`openssl rand -hex 24` each), the R2 values, and `PGBR_CIPHER_PASS` (`openssl rand -base64 48`).
- `migrate.env` / `app.env`: the same migrator / app passwords inside the URLs.
- `app.env`: the Worker's secrets (`IG_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`, `IG_USER_ID`, `GEMINI_API_KEY`, `ADMIN_TOKEN`, Slack/Telegram…). **Keep `DRY_RUN=true`.**
- `.env`: `CLOUDFLARE_TUNNEL_TOKEN`.

One `VAR=value` per line, no comment after a value.

**Put a copy of `PGBR_CIPHER_PASS` and the three passwords in your password manager now.** Without the cipher pass no backup can be restored, and the copy on the VPS is lost with the VPS.

## 4. Start

```bash
docker compose up -d --build                 # postgres, migrate, api, worker
docker compose --profile tunnel up -d         # + cloudflared
docker compose ps                             # api healthy, migrate exited 0
curl -s https://ig.<your-domain>/health       # ok
```

Backups, right after the first start:

```bash
./backup.sh stanza-create
./backup.sh full
./restore-drill.sh                            # restore into a throwaway container and compare
```

Host crontab (`crontab -e` as `insta`), times in the VPS's zone:

```cron
0 2 * * 0     ~/insta-dm/deploy/backup.sh full  >> ~/backup.log 2>&1
0 2 * * 1-6   ~/insta-dm/deploy/backup.sh diff  >> ~/backup.log 2>&1
15 * * * *    ~/insta-dm/deploy/backup.sh check >> ~/backup.log 2>&1
0 4 1 * *     ~/insta-dm/deploy/restore-drill.sh >> ~/restore-drill.log 2>&1
```

A failed backup or check alerts Slack/Telegram with the settings in `app.env`. WAL is archived continuously (at least every 5 minutes), so a lost disk loses minutes of data, not a day.

## 5. Copy the Worker's data and token

So the VPS knows which comments it has seen, who has had a DM, and each Reel's script. On your laptop:

```bash
scripts/export-d1.sh d1-export
npx wrangler kv key get --binding TOKENS --remote ig_token > ig_token.json
scp -r d1-export ig_token.json insta@<vps>:~/insta-dm/
```

On the VPS, from `deploy/`:

```bash
docker compose run --rm --no-deps -v "$PWD/../d1-export:/import:ro" migrate node scripts/import-d1.mjs /import
docker compose exec -T worker node dist/main.js kv-put ig_token < ../ig_token.json
rm -r ../d1-export ../ig_token.json
```

Both are safe to repeat. Run the import again right before cutover to pick up what changed in between.

## 6. Shadow run (3 days)

The Worker stays live and copies every webhook to the VPS, which decides in `DRY_RUN` (classifies, writes replies, posts nothing):

```bash
# on the laptop
npx wrangler secret put SHADOW_WEBHOOK_URL     # https://ig.<your-domain>/webhook
```

Note the time you set it (ms: `date +%s000`). Both sides call Gemini during the shadow run, so Decisions and Gemma usage doubles for those days. Both also refresh the Instagram token on their own; that's harmless.

After 3 days:

```bash
npx wrangler d1 execute insta-dm --remote --json \
  --command "SELECT comment_id, label, dm_status, reply_status FROM comments WHERE commented_at > <start_ms>" > d1.json
scp d1.json insta@<vps>:~/
# on the VPS, from deploy/
docker compose exec -T worker node scripts/compare-shadow.mjs - <start_ms> < ~/d1.json
```

**Done when:** no comment is missing on the VPS, labels agree on ≥ 95% (they come from a model, so a few differ), and `./restore-drill.sh` passed.

## 7. Cutover

1. Import once more (step 5).
2. In `app.env` set `DRY_RUN=false` (keep `DMS_ENABLED=false`, as on the Worker now), then `docker compose up -d api worker`.
3. Meta app → Webhooks → Instagram: callback URL `https://ig.<your-domain>/webhook`, same verify token. Meta calls `GET /webhook` to check it.
4. On the Worker: `npx wrangler secret delete SHADOW_WEBHOOK_URL`, and set `DRY_RUN = "true"` in `wrangler.jsonc` + `npm run deploy`, so it can't post if anything still reaches it. Keep it deployed for a week as the way back.
5. Watch `docker compose logs -f worker` and `curl -s localhost:8787/admin/stats -H "Authorization: Bearer $ADMIN_TOKEN"` for the first hours.

**Rollback:** comments the VPS handled aren't in D1, and the Worker's hourly sweep would find them and reply to them a second time. So:

1. Point Meta's callback back at the Worker URL. Leave the Worker in `DRY_RUN = "true"`.
2. `curl -X POST https://insta-dm.<you>.workers.dev/admin/sweep -H "Authorization: Bearer $ADMIN_TOKEN"`: the sweep stores those comments as dry runs, so they're never answered again.
3. Set `DRY_RUN = "false"`, `npm run deploy`, and stop the VPS: `docker compose stop api worker`.

## Day to day

```bash
docker compose logs -f worker | grep -v '"level":"info"'   # warnings and errors
docker compose exec -u postgres postgres psql -d insta     # SQL (superuser, careful)
./backup.sh info                                           # backups in R2
git pull && docker compose up -d --build                   # deploy; migrate runs first
```

The admin API (`/admin/*`) is the same as on the Worker (README).

## Develop and test locally

```bash
docker build -t insta-postgres:dev deploy/postgres
docker run -d --name insta-pg-dev -p 55432:5432 -e POSTGRES_PASSWORD=devsuper -e POSTGRES_DB=insta \
  -e MIGRATOR_PASSWORD=devmig -e APP_PASSWORD=devapp insta-postgres:dev
TEST_PG_ADMIN_URL=postgres://postgres:devsuper@localhost:55432/postgres npm run test:node
npm test   # the Worker suite, unchanged
```

`npm run test:node` runs the whole suite on Node against Postgres through the shims in `test/node/`, plus `test/node/server.test.ts` (adapters, retries and dead letters, the HTTP api and pg-boss consumer end to end). Tests connect as `insta_app`, so a missing grant fails them.
