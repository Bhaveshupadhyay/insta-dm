# insta-dm

Instagram comment-to-DM automation on Cloudflare Workers. When someone comments on a Reel asking for the link, it sends them a Private Reply DM, posts a varied public reply, skips spam, and stays within Instagram's limits.

The full design is in [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md).

## Status

| Phase | | |
|---|---|---|
| 0. Setup | Meta app, token, Cloudflare + Gemini keys | manual |
| **1. Skeleton** | webhook + signature check + queue + D1 claim, DRY_RUN | **done** |
| 2. DM path | keyword classifier, private reply, rate budget, error matrix | next |
| 3–7 | smart classify, public replies, reliability, admin + skill, go live | |

## What Phase 1 does

- `GET /webhook` answers Meta's subscription check (`hub.verify_token`).
- `POST /webhook` checks `X-Hub-Signature-256` (HMAC-SHA256 with the app secret, constant-time compare), drops your own comments and comments on Reels not in the `reels` table, queues the rest to `comments-in` in one `sendBatch`, and returns 200. It never calls Instagram or Gemini.
- The `comments-in` consumer **claims** each comment with `INSERT … ON CONFLICT DO NOTHING`, so a comment delivered twice is stored once and the second copy is dropped. Comments on disabled Reels become `skipped`, comments older than 6.5 days become `expired`, and the rest wait as `pending` for the DM path in Phase 2.
- Nothing is sent to Instagram yet. `DRY_RUN` stays `true`.

## Develop

```bash
npm install
cp .dev.vars.example .dev.vars   # fill in values
npm run db:migrate:local
npm run dev
npm test
npm run typecheck
```

`.npmrc` sets `legacy-peer-deps`, because npm 10 crashes resolving vitest 4's peer set otherwise.

## Deploy (Phase 0 must be done first)

```bash
npx wrangler login
npx wrangler queues create comments-in
npx wrangler queues create comments-dlq
npx wrangler secret put IG_APP_SECRET
npx wrangler secret put WEBHOOK_VERIFY_TOKEN
npx wrangler secret put IG_USER_ID
npm run deploy                # provisions the D1 database on first deploy
npm run db:migrate:remote
```

Then edit `scripts/seed-reel.sql` with your Reel's media ID and run it with `wrangler d1 execute insta-dm --remote --file scripts/seed-reel.sql`. Paste `https://<worker>/webhook` into the Meta app's webhook settings and subscribe to the `comments` field.

**Phase 1 done when:** a test comment shows up in D1 (`npx wrangler d1 execute insta-dm --remote --command "SELECT * FROM comments"`), and a repeated delivery doesn't add a second row.
