# Running insta-dm on the VPS (phase 1)

Phase 1 of [PRODUCT_PLAN.md](PRODUCT_PLAN.md): the same single-account bot, on a Hostinger VPS with Postgres 18, pg-boss and pgBackRest instead of D1, KV and Queues. The code in `src/` is shared: the Worker keeps running unchanged until cutover.

```
Meta ─▶ Cloudflare (proxied DNS) ─▶ caddy ─▶ api ──┐
                                                   ├─▶ postgres (insta_app role) ─▶ pgBackRest ─▶ R2
                                          worker ──┘     pg-boss queues + cron
```

| Container | Runs | Memory |
|---|---|---|
| `postgres` | Postgres 18 + pgBackRest (WAL to R2) | `shared_buffers` 2 GB, limit 4 GB, protected from the OOM killer |
| `migrate` | schema, pg-boss, grants, then exits | — |
| `api` | `/webhook`, `/admin/*`, `/health` on :8787 | 1 GB |
| `worker` | queue consumers (`comments-in`, `public-replies`, `analyze-reel`, DLQs) + the three crons | 1.5 GB |
| `caddy` | HTTPS on :443, for Cloudflare's addresses only | 256 MB |

## 1. Prepare the VPS (once)

Ubuntu 24.04 on a KVM 2 (2 vCPU, 8 GB, 100 GB NVMe).

```bash
# a user for the app, ssh keys only
adduser --disabled-password insta && usermod -aG sudo insta
# firewall: ssh only (Docker opens 443 for caddy by itself, see below)
ufw default deny incoming && ufw allow OpenSSH && ufw enable
apt-get update && apt-get install -y unattended-upgrades git curl
# Docker Engine + compose plugin: https://docs.docker.com/engine/install/ubuntu/
usermod -aG docker insta
# 2 GB swap, used only under pressure (section 1.5)
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/99-swappiness.conf && sysctl --system
```

Docker publishes ports past `ufw`; the compose file binds the api to `127.0.0.1` only and publishes just caddy's 443, where anyone not on a Cloudflare address is cut off ([Caddyfile](../deploy/Caddyfile)). Other Cloudflare customers use those addresses too; section 4.1 closes that gap. If Hostinger's own firewall is on, allow TCP 443 there.

## 2. Cloudflare (once)

- **R2**: create bucket `insta-dm-backups`, then an R2 API token with *Object Read & Write* on that bucket only. Note the account's S3 endpoint (`<account-id>.r2.cloudflarestorage.com`).
- **DNS**: in the `makable.tech` zone add an `A` record, name `ig`, content the VPS's IPv4 address, **Proxied** (orange cloud). No `AAAA` record. `insta.makable.tech` stays on the Worker until cutover.
- **Certificate**: SSL/TLS → Origin Server → Create Certificate, for `*.makable.tech` and `makable.tech`. Keep the page open: the private key is shown once, and goes into `deploy/certs/` in section 3.
- **SSL mode: Full (strict)** for `ig.makable.tech`. Set it with a Configuration Rule for that hostname if other sites on `makable.tech` need a different mode.

## 3. Configure

```bash
git clone <repo> ~/insta-dm && cd ~/insta-dm/deploy
for f in .env postgres.env migrate.env app.env; do cp "$f.example" "$f"; done
chmod 600 .env postgres.env migrate.env app.env
```

- `postgres.env`: three different passwords (`openssl rand -hex 24` each), the R2 values, and `PGBR_CIPHER_PASS` (`openssl rand -base64 48`).
- `migrate.env` / `app.env`: the same migrator / app passwords inside the URLs.
- `app.env`: the Worker's secrets (`IG_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`, `IG_USER_ID`, `GEMINI_API_KEY`, `ADMIN_TOKEN`, Slack/Telegram…). **Keep `DRY_RUN=true`.**
- `TOKEN_ENC_KEY` in `app.env` (`openssl rand -base64 32`) encrypts creators' tokens. If the Worker already has one, use the same: the accounts you import were encrypted with it.
- `certs/`: the origin certificate and its key from section 2:
  ```bash
  mkdir -m 700 certs && nano certs/origin.pem && nano certs/origin.key && chmod 600 certs/*
  ```

One `VAR=value` per line, no comment after a value.

**Put a copy of `PGBR_CIPHER_PASS`, `TOKEN_ENC_KEY` and the three passwords in your password manager now.** Without the cipher pass no backup can be restored, and the copy on the VPS is lost with the VPS.

## 4. Start

```bash
docker compose up -d --build                 # postgres, migrate, api, worker, caddy
docker compose ps                             # api healthy, migrate exited 0
curl -s https://ig.makable.tech/health       # ok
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

### 4.1 Only answer our own Cloudflare zone (recommended, before cutover)

Caddy drops connections from outside Cloudflare, but any Cloudflare customer could point a domain of theirs at the VPS's IP and skip our zone's firewall rules. The webhook and `/admin` still check their own credentials. To close it, Cloudflare shows Caddy a certificate only our zone has ([Authenticated Origin Pulls](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/set-up/per-hostname/), free plan included).

1. In `deploy/certs`, make a CA used for nothing else, and a client certificate signed by it. The names carry the month, so a renewal never touches the files in use:
   ```bash
   N=$(date +%Y-%m)
   openssl req -x509 -newkey rsa:4096 -nodes -sha256 -days 1826 -subj "/CN=makable.tech origin pull CA $N" -keyout client-ca-$N.key -out client-ca-$N.pem
   openssl req -newkey rsa:2048 -nodes -subj "/CN=ig.makable.tech" -keyout client-$N.key -out client-$N.csr
   echo "basicConstraints=CA:FALSE" > client-$N.ext
   openssl x509 -req -in client-$N.csr -CA client-ca-$N.pem -CAkey client-ca-$N.key -CAcreateserial -days 1826 -sha256 -extfile client-$N.ext -out client-$N.pem
   ```
2. Cloudflare: SSL/TLS → Origin Server → Authenticated Origin Pulls → **Per-hostname** → Upload certificate: `client-<month>.pem` and `client-<month>.key`. Add the hostname `ig.makable.tech`, save, and wait until its status is **Active**.
3. Uncomment the `client_auth` block in `deploy/Caddyfile` and put the CA's file name in it, then, from `deploy/`:
   ```bash
   docker compose up -d --force-recreate caddy
   ```
4. Check that `https://ig.makable.tech/health` still answers. If it doesn't, comment the block out again and recreate caddy: the certificate isn't active at Cloudflare yet.
5. Keep only the CA certificate, `client-ca-<month>.pem`. From `deploy/certs`, with `N` as in step 1:
   ```bash
   rm client-ca-$N.key client-ca-$N.srl client-$N.key client-$N.csr client-$N.ext client-$N.pem
   ```

Both certificates expire after 5 years, and then the site stops answering. Have Cloudflare warn you 30 and 14 days before: Notifications → Add → *Hostname-level Authenticated Origin Pulls Certificate Expiration Alert*.

**Renewing.** Caddy trusts both CAs until Cloudflare has switched every hostname. It restarts twice, and requests fail for the second or two that takes, so pick a quiet moment.

1. Run step 1 above again. It makes new files; the ones in use stay as they are.
2. In `deploy/Caddyfile`, trust both: `trust_pool file /certs/client-ca-<old>.pem /certs/client-ca-<new>.pem`. Then `docker compose up -d --force-recreate caddy`, and check each hostname's `/health`.
3. Cloudflare: upload the new certificate as in step 2 above, and associate **every hostname the old one has**: `ig.makable.tech`, and `insta.makable.tech` if it has moved (section 7, step 5). One you leave out stops answering at step 5.
4. Wait until every hostname's status is **Active** with the new certificate. Until then Cloudflare may still show the old one, and `/health` can't tell you, because Caddy accepts both.
5. Remove the old CA from the Caddyfile, recreate caddy and check each `/health` again. If one fails, put it back: that hostname still uses the old certificate.
6. Delete the old certificate in Cloudflare and the old CA file, then clean up as in step 5 above.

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
docker compose run --rm --no-deps -T worker node dist/main.js kv-put ig_token < ../ig_token.json
rm -r ../d1-export ../ig_token.json
```

Both are safe to repeat. The import keeps rows already in Postgres as they are; at cutover it runs with `--refresh`, which overwrites every row the Worker also has with the Worker's version (its settings, like a Reel you disabled, and its real sent/dry-run states win over the shadow run's). `--refresh` also removes connected accounts, their Reels and their data that the Worker no longer has, so what a creator deleted there doesn't stay on the VPS, and replaces `audit_log` with the Worker's. Other rows only on the VPS are kept.

## 6. Shadow run (3 days)

The Worker stays live and copies every webhook to the VPS, which decides in `DRY_RUN` (classifies, writes replies, posts nothing):

```bash
# on the laptop
npx wrangler secret put SHADOW_WEBHOOK_URL     # https://ig.makable.tech/webhook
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

Only one side may post at any moment. So both sides stop processing first, the VPS gets the Worker's final state, and only then does the VPS start. Webhooks keep arriving throughout: the Worker still accepts them (and forwards them to the VPS), and nothing that arrives in between is lost, it waits in the VPS's queue.

1. **Pause processing on both sides:**
   ```bash
   # laptop: the Worker's consumers stop; its fetch handler still accepts and forwards webhooks
   npx wrangler queues pause-delivery comments-in
   npx wrangler queues pause-delivery public-replies
   # VPS, from deploy/: the api keeps accepting webhooks, their jobs wait in Postgres
   docker compose stop worker
   ```
   Once both pause commands have succeeded, note the time: that's `T1`. (Taken any earlier, an invocation that started between `T1` and the pause could outlive the wait in step 3.)
2. **Make the Worker unable to post later:** `DRY_RUN = "true"` in `wrangler.jsonc` + `npm run deploy`.
3. **Barrier: wait until `T1` + 15 minutes.** A queue consumer invocation can't run longer than 15 minutes (Cloudflare's wall-clock limit), and a deploy doesn't stop invocations already running, so after that nothing that started before the pause, on any version, is still sending. Then check nothing was left mid-send:
   ```bash
   npx wrangler d1 execute insta-dm --remote --command \
     "SELECT comment_id, dm_status, reply_status FROM comments WHERE dm_status = 'sending' OR reply_status = 'posting'"
   ```
   A row here was cut off mid-send (it may or may not have gone out); look at it on Instagram and settle it with the admin API before going on.
4. **Final import with `--refresh`:** export D1 and the token as in step 5, then run `scripts/import-d1.mjs --refresh /import` (the token command there uses a one-off container, so the worker stays stopped). Every row the Worker has now carries the Worker's settings and real sent states, and what creators deleted on the Worker since the first import is gone here too. The Worker also decides whether the server's own account is paused: a pause or resume made on the VPS before this import doesn't count, so make it again afterwards. **Never run `--refresh` once the VPS has started (step 6):** it would remove creators who connected there. Then give the replies the Worker had queued (their messages stay in its paused queue) a job on the VPS:
   ```bash
   docker compose run --rm --no-deps -T worker node dist/main.js requeue-replies
   ```
   It only adds jobs; the worker still isn't running. A row that already has a VPS job still gets one reply: the replies consumer claims a `queued` row once.
5. **Move webhooks.** Meta app → Webhooks → Instagram: callback URL `https://ig.makable.tech/webhook`, same verify token (Meta calls `GET /webhook` to check it). To move `insta.makable.tech` (login and legal pages) too, take it off the `makable-insta-proxy` Worker and add a proxied `A` record like `ig`'s; the certificate already covers it. **Before moving it**, give `insta.makable.tech` the same Full (strict) SSL mode as `ig` (section 2), and add it to the origin-pull certificate if you did section 4.1; after, check `https://insta.makable.tech/health`. Then `npx wrangler secret delete SHADOW_WEBHOOK_URL`.
6. **Start the VPS posting.** Note the cutover time first, `date +%s000` (rollback needs it, and it must be taken before the worker starts). In `app.env` set `DRY_RUN=false` (keep `DMS_ENABLED=false`, as on the Worker now), then `docker compose up -d api worker`. The jobs that waited since step 1 run now: comments the Worker already decided are skipped, the rest are answered once.
7. Watch `docker compose logs -f worker` and `curl -s localhost:8787/admin/stats -H "Authorization: Bearer $ADMIN_TOKEN"` for the first hours. Keep the Worker deployed for a week as the way back, **in `DRY_RUN` with both queues still paused**: its hourly sweep still finds comments, but nothing processes them, so D1 doesn't fill with dry-run rows for comments the VPS answers.

**Rollback.** The Worker's duplicate guards only look at D1. So the VPS stops, everything it decided is copied into D1, and only then does the Worker process anything again:

1. **Stop the VPS deciding:** `docker compose stop worker` (it finishes the batch in hand, then exits). Point Meta's callback back at the Worker URL; the Worker's queues are still paused, so new webhooks wait there. Then `docker compose stop api`.
2. **Check nothing was left mid-send on the VPS:**
   ```bash
   docker compose exec -T -u postgres postgres psql -d insta -c \
     "SELECT comment_id, dm_status, reply_status FROM comments WHERE dm_status = 'sending' OR reply_status = 'posting'"
   ```
   The export below writes such a DM as `failed` (never sent again automatically); a `posting` reply blocks any other reply to that comment.
3. **Copy the VPS's state into D1.** Comments, DM recipients and thread summaries from the cutover time you noted in step 6 (or 0 for everything); accounts, Reels, calls to action and the audit log whole. It also removes from D1 the connected accounts (with their tokens), Reels and data that creators deleted on the VPS, so don't let the Worker post, or move `insta.makable.tech` back, before this is done. The Worker needs the VPS's `TOKEN_ENC_KEY` to read the tokens, and D1 the latest migrations (`npm run db:migrate:remote`):
   ```bash
   # on the VPS, from deploy/
   docker compose run --rm --no-deps -T migrate node scripts/export-vps-to-d1.mjs <cutover_ms> > ~/vps-to-d1.sql
   # on the laptop
   scp insta@<vps>:~/vps-to-d1.sql .
   tail -1 vps-to-d1.sql     # must be "-- end"; if not, the file was cut off: export again
   npx wrangler d1 execute insta-dm --remote --file vps-to-d1.sql
   rm vps-to-d1.sql && ssh insta@<vps> rm vps-to-d1.sql     # it holds access tokens (encrypted)
   ```
   A VPS row replaces the D1 row when it records a real send (a DM sent or attempted, a reply sent or being posted) or is newer, so D1 ends with the VPS's final state for every comment it answered.
4. **Retire replies queued before cutover.** Their messages may still be in the Worker's paused `public-replies` queue and would post on resume, days late. The replies consumer posts only a row still `queued`, so skip those rows first:
   ```bash
   npx wrangler d1 execute insta-dm --remote --command \
     "UPDATE comments SET reply_status = 'skipped', last_error = 'rollback:stale_reply' WHERE reply_status = 'queued'"
   ```
   Queued DMs need nothing: a DM is only sent for a row still `pending`, and the export settled the VPS's own.
5. **Let the Worker post again:** if sending was stopped for the whole server on the VPS (`paused` in `/admin/stats`, or "Stop all sending"), stop it on the Worker first, with `POST /admin/pause`: that switch isn't in D1. If you had moved `insta.makable.tech`, point it back at the `makable-insta-proxy` Worker now. Then `DRY_RUN = "false"` + `npm run deploy`, then `npx wrangler queues resume-delivery comments-in` and `public-replies`. The messages that waited are processed now; a comment already in D1 is stored once and only a still-`pending` DM is retried, so nothing the VPS answered is answered again. (Messages older than the queue's retention, 4 days by default, have expired; the hourly sweep picks those comments up again.)

## Day to day

```bash
docker compose logs -f worker | grep -v '"level":"info"'   # warnings and errors
docker compose exec -u postgres postgres psql -d insta     # SQL (superuser, careful)
./backup.sh info                                           # backups in R2
git pull && docker compose up -d --build                   # deploy; migrate runs first
```

The admin API (`/admin/*`) is the same as on the Worker (README).

## Upgrading to several accounts

Once, on a database made before phase 2. A new one has the role already (`deploy/postgres/initdb/10-roles.sh`), and without it the migration stops and changes nothing.

1. Create the dashboard's role, as the superuser:
   ```bash
   docker compose exec -u postgres postgres psql -d insta -c "CREATE ROLE insta_api NOLOGIN" -c "GRANT insta_api TO insta_app WITH INHERIT FALSE, SET TRUE"
   ```
2. Add `TOKEN_ENC_KEY` to `app.env` (section 3). Without it `/connect` and the dashboard are off.
3. `git pull && docker compose up -d --build`. Within 15 minutes the worker encrypts the tokens already stored.

Backups made before this still hold those tokens unencrypted (inside the encrypted repository), until they expire.

## Closed alpha: turning DMs on

`DMS_ENABLED` is one switch for every account. Nothing is DM'd while it is `false`, whatever creators save.

1. Deploy (`git pull && docker compose up -d --build`); the migration for the Review page runs first.
2. See which Reels will send, and what. This includes DMs set long ago through `/admin/reels`:
   ```bash
   docker compose exec -u postgres postgres psql -d insta -c "SELECT COALESCE(a.username, 'own account') AS who, r.media_id, r.title, r.dm_template FROM reels r LEFT JOIN accounts a ON a.ig_user_id = r.ig_user_id WHERE r.enabled = 1 AND TRIM(r.dm_template) <> ''"
   ```
3. Set `DRY_RUN=true` and `DMS_ENABLED=true` in `app.env`, then `docker compose up -d`. **A dry run also stops public replies.** Comments now show "DM (test only, not sent)" in Activity. People counted in a dry run don't get that Reel's DM later, so keep it short or use a test Reel.
4. Set `DRY_RUN=false`, `docker compose up -d`, and comment on a test Reel from another account: the DM must arrive.
5. Add the creators as testers in the Meta app (Standard Access works for them only), and send them `https://insta.makable.tech/connect`. Until App Review grants Advanced Access, Meta sends no comment webhooks for them: the hourly sweep answers, or "Check for new comments" on the Reel ([APP_REVIEW.md](APP_REVIEW.md)).

**The check of 200** (phase 5 is done after a week with no wrong DM in it and no spam block). A random sample of what was really sent:

```bash
docker compose exec -u postgres postgres psql -d insta -c "SELECT c.text, c.label_source, ROUND(c.confidence::numeric, 2) AS sure, t.offer, r.title FROM comments c JOIN reels r ON r.media_id = c.media_id LEFT JOIN ctas t ON t.media_id = c.media_id WHERE c.dm_status = 'sent' AND c.dm_sent_at > (EXTRACT(EPOCH FROM now()) - 7 * 86400) * 1000 ORDER BY random() LIMIT 200"
```

Put wrong ones in `fixtures/eval-offers.json` and run the eval before changing the question. It needs Node 22.18+ and `GEMINI_API_KEY` (exported, or in `.dev.vars` in the repository's root), so your own machine is the easiest place. From `deploy/`:

```bash
(cd .. && node scripts/eval.mjs fixtures/eval-offers.json)
```

Spam blocks come as a Slack/Telegram alert.

To stop: "Stop all sending" on the Admin page, or `DMS_ENABLED=false` for DMs only.

## A commenter asks for their data to be deleted

The privacy policy gives us 30 days. Put in their username, without the @. From `deploy/`:

```bash
docker compose exec -T -u postgres postgres psql -d insta -v name='THEIR_USERNAME' -v id='' < erase-commenter.sql
```

It erases their comments, also those under an older username, and their dead letters. It also clears all thread summaries, because one can retell a comment that we never stored; they are made again when a reply needs them.

If several people have used that username, it erases nothing and lists them with their IDs. Find out which one is asking, for example by what they wrote, and run it again with `id='THEIR_ID'`.

If it found 0 comments, they changed their username since they commented. Ask for the old one, or for the Reel and roughly what they wrote, and find their ID:

```bash
docker compose exec -u postgres postgres psql -d insta -c "SELECT user_id, username, text FROM comments WHERE text ILIKE '%WORDS_THEY_WROTE%' AND user_id <> ''"
```

Then run the first command again with that ID in `id=''`.

Their row in `dm_recipients` (an ID, no name) stays, so they don't get the same DM again; delete it too if they ask for that.

## Develop and test locally

```bash
docker build -t insta-postgres:dev deploy/postgres
docker run -d --name insta-pg-dev -p 55432:5432 -e POSTGRES_PASSWORD=devsuper -e POSTGRES_DB=insta \
  -e MIGRATOR_PASSWORD=devmig -e APP_PASSWORD=devapp insta-postgres:dev
TEST_PG_ADMIN_URL=postgres://postgres:devsuper@localhost:55432/postgres npm run test:node
npm test   # the Worker suite, unchanged
```

`npm run test:node` runs the whole suite on Node against Postgres through the shims in `test/node/`, plus `test/node/server.test.ts` (adapters, retries and dead letters, the HTTP api and pg-boss consumer end to end). Tests connect as `insta_app`, so a missing grant fails them.
