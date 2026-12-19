# insta-dm

Instagram comment-to-DM automation on Cloudflare Workers. When someone comments on a Reel asking for the link, it sends them a Private Reply DM, posts a varied public reply, skips spam, and stays within Instagram's limits.

The full design is in [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md).

## Status

| Phase | | |
|---|---|---|
| 0. Setup | Meta app, token, Cloudflare + Gemini keys | manual |
| 1. Skeleton | webhook + signature check + queue + D1 claim, DRY_RUN | done |
| 2. DM path | private reply, rate budget, error matrix | done (live send untested against Meta) |
| 3. Smart classify | Decisions API decides every DM + review status | built; eval against the live API still to run |
| 4. Public replies | Gemma reply + validator + thread context + delayed queue | built; reply eval against live Gemma still to run |
| 5. Reliability | reconciler, polling sweep, token refresh, DLQs, kill switch | done (sweep and refresh untested against Meta) |
| **6. Admin** | `/admin/*` API | **done**; the Antigravity skill is left out for now |
| 7. Go live | DRY_RUN off on one Reel | next |

## What Phase 1 does

- `GET /webhook` answers Meta's subscription check (`hub.verify_token`).
- `POST /webhook` checks `X-Hub-Signature-256` (HMAC-SHA256 with the app secret, constant-time compare), drops your own comments and comments on Reels you turned off, queues the rest to `comments-in` in one `sendBatch`, and returns 200. It never calls Instagram or Gemini.
- The `comments-in` consumer **claims** each comment with `INSERT … ON CONFLICT DO NOTHING`, so a comment delivered twice is stored once and the second copy is dropped. Comments on disabled Reels become `skipped`, comments older than 6.5 days become `expired`, and the rest wait as `pending` for the DM path in Phase 2.
- Nothing is sent to Instagram yet. `DRY_RUN` stays `true`.

## What Phase 2 adds

- **No keyword matching decides a DM.** A keyword says nothing about intent ("I don't need the link" contains "link"), so every comment with text goes to the Decisions API (Phase 3). A comment with no text is skipped.
- **One DM per user per Reel** through `dm_recipients`.
- **Hourly budget** ([src/ratelimit.ts](src/ratelimit.ts)): at most `DM_PER_HOUR` (600) DMs in any rolling hour, dry-run ones included. Over budget, the comment goes back to `pending` and the message retries in 5 min (10 min while Meta's usage headers report over 80%).
- **Private reply** ([src/instagram.ts](src/instagram.ts)) with the error matrix from the plan: rate limits retry in 5–15 min, 5xx/timeouts back off exponentially, an expired token (190) or a permission error pauses that account (see [Several accounts](#several-accounts-phase-2)), a deleted comment or unavailable user is `failed`, and "already replied" counts as `sent`.
- With `DRY_RUN=true` nothing is sent; the row becomes `dry_run`, which counts toward the budget.

The access token lives in KV under `ig_token`:

```bash
npx wrangler kv key put --binding TOKENS --remote ig_token '{"access_token":"<long-lived token>"}'
```

To resume after a pause, call `POST /admin/resume` (see the admin API below).

**Before turning `DRY_RUN` off**, clear dry-run rows, or the people in them will count as already DM'd:

```bash
npx wrangler d1 execute insta-dm --remote --command "DELETE FROM dm_recipients WHERE comment_id IN (SELECT comment_id FROM comments WHERE dm_status = 'dry_run'); DELETE FROM comments WHERE dm_status = 'dry_run';"
```

**Phase 2 done when:** your test account receives the DM once, and a 1,000-comment dry run (`IG_APP_SECRET=... node scripts/load-test.mjs https://<worker>/webhook <media_id>`) ends with 600 `dry_run` and the rest `pending`. Comments held back by the budget retry up to 5 times (about 25 min) and then land in `comments-dlq` with their row still `pending` in D1; the reconciler requeues them as the budget frees up.

## What Phase 3 adds

- **Decisions API** ([src/decisions.ts](src/decisions.ts)) decides every DM. Each batch makes at most one call per Reel. The Reel's `keywords` go into the input as `request_phrases`: the phrase the Reel asked people to comment, given as context, not matched. `POST https://generativelanguage.googleapis.com/v1beta/decisions` with model `gemini-decision-1` and one `choice` question per comment: `wants_link`, `question`, `spam` or `other`.
- The API's `input` is **shared by every question** in a request (there is no per-question input), so the comments go into `input` as JSON (`comments.q0`, `comments.q1`, …) and each question names its own key. The input says the comments are untrusted text.
- Thresholds: `wants_link` probability ≥ 0.80 gets the DM, 0.50–0.80 goes to `review`, and anything lower takes the top label.
- 5-second timeout. A temporary failure (429, 5xx, timeout, network) puts the comments back to `pending` and retries the message later: after the wait a 429 asks for, else 60 s, plus 0–30 s of jitter (at most 5 min). After 4 attempts the comment goes to `review`. Other failures (400, safety block) go to `review` at once. Nobody is DM'd without the API's approval. Without `GEMINI_API_KEY` every comment goes to `review`. Every comment now costs part of a call (up to 10 per call), so watch the RPD limit below on busy Reels.
- Free-tier limits for `gemini-decision-1` (AI Studio, per project): 200 RPM, 50,000 TPM, 10,000 RPD.

```bash
npx wrangler secret put GEMINI_API_KEY
```

**Phase 3 done when** the prompt eval reaches 95% on "gets the DM" vs not. Put `GEMINI_API_KEY=...` in `.dev.vars` (the scripts read it from there), then:

```bash
node scripts/eval.mjs fixtures/eval-real.json
node scripts/eval.mjs
```

[fixtures/eval-real.json](fixtures/eval-real.json) holds 286 real comments (179 distinct) from five of the account's Reels, pulled 2026-12-13; identical comments are merged with a `count`, and the score is shown both per distinct comment and weighted by count. Two Reels offer nothing by DM, to catch wrong DMs on ordinary traffic. The labels are a first pass: check the ones marked `ambiguous`. [fixtures/eval-comments.json](fixtures/eval-comments.json) is the older 100-comment sample written for development (English and Hinglish requests, praise, tags, questions, spam, tricky negatives and prompt-injection attempts).

## What Phase 4 adds

- **Edit [src/voice.ts](src/voice.ts) first.** It holds your persona, 10 example replies in your voice (they're what make Gemma's Hinglish sound like you), the reply rules and the blocked-word list. There are no stock replies: when no model writes a valid reply, nothing is posted.
- After a comment's DM outcome is final, the comments consumer queues a public reply on `public-replies` with a random 15–90 s delay, with probability `public_reply_rate`:
  - DM sent → "check your DMs" style
  - question → answered only from the Reel's `faq`, otherwise "DM me"
  - other (praise etc.) → short thanks
  - spam, review, repeat commenters (`duplicate_user`), failed or held DMs → no reply
  - a comment that tags anyone other than our own account (`IG_USERNAME`) → no reply: "@friend phir kab? 😂" is talking to that friend. Tagging our account ("@justmoodbites 😢") still gets one.
- **Gemma 4** ([src/generate.ts](src/generate.ts)): `gemma-4-26b-a4b-it` by default (`GEMMA_MODEL`; `gemma-4-31b-it` is the other hosted size), `systemInstruction` with the rules, the comment in `<comment>` tags marked untrusted, temperature 0.9, thinking off (`thinkingLevel: "minimal"`), 12 s timeout. When Gemma answers 503 ("high demand"), 429, a 5xx or times out, the models in `REPLY_BACKUP_MODELS` are asked in order, once each: `gemini-3.5-flash-lite`, then `gemini-3.1-flash-lite`, then `gemini-flash-lite-latest` (Flash Lite models have a free 500 requests a day). If all of them fail that way, the reply waits and tries again: 2, 4, 8, 16, 32 min, then hourly, about 3 hours in all (the `public-replies` queue allows 10 retries). After that it is skipped, nothing is posted, and a `replies.model_unavailable` alert goes out at most once an hour.
- **Reel script** (optional, `script` on the Reel, migration `0003`): what you say in the Reel, as a transcript or summary of at most 4,000 characters. Gemma gets it for questions and other comments (not for "check your DMs" replies), so it can answer "why did Rohan do that?" from the story or react to it. Gemma 4's context (~262K tokens) isn't the limit; the free tier's tokens per minute is, so the script is capped and each call stays around 2.5K tokens.
- **Validator** on every reply: ≤ 120 characters, no links or domains, no `@`, no phone numbers, no blocked words, no internal labels (an injected "reply wants_link" echoed back), no "check your DMs" or "sent it" on a comment that got no DM, not a repeat of the last 20 replies. A model whose reply fails the validator, or that fails for a lasting reason (4xx, bad output), hands over to the next backup model. If none writes a valid reply, the reply is skipped, nothing is posted, and a `replies.model_failed` alert goes out at most once an hour.
- **Reply threads** ([src/thread.ts](src/thread.ts)): when someone replies under a comment (Instagram's webhook gives its `parent_id`), the bot reads the thread from Instagram (`GET /{comment_id}` and `GET /{comment_id}/replies`), so the prompt has the top-level comment and everything said after it, including the bot's own earlier replies and any you wrote by hand, marked "You". Replies posted after the comment being answered are left out. If the thread can't be read, the reply waits and tries again. It is skipped if the top-level comment was deleted or the thread has more than 500 replies (10 pages): it never replies without the whole conversation.
  - **Reply limit**: the bot posts at most 3 replies under one top-level comment, counting its reply to the comment itself. Change the default with `MAX_THREAD_REPLIES`, or per Reel with `max_thread_replies` on `POST /admin/reels`.
  - **Long threads**: up to ~12,000 characters (~3K tokens) of messages go in word for word. Past that, the newest 4 stay word for word and the older ones are folded into a summary saved in the `threads` table. The summary is only rewritten when the messages after it outgrow the budget again, so most replies make no extra call. If the summary can't be written, the whole thread is sent.
- **Posting**: `POST /{comment_id}/replies`. The row moves to `posting` just before the POST, so if Instagram takes the reply but saving `sent` fails, a retry won't post it again (and it counts toward the thread limit). Rate limits wait 10 min. A spam block halves that Reel's `public_reply_rate` (floor 0.1), logs an alert and waits 10 min. An expired token pauses everything. A deleted comment is marked `failed`.
- With `DRY_RUN=true` the reply is written and stored (`reply_status = 'dry_run'`) but not posted, so you can read what it would have said.
- Gemma 4's free-tier limits aren't in Google's docs. Check your project's limits in AI Studio. The reply queue sends one at a time.

**Phase 4 done when** generated replies pass the validator and injection attempts never post bad text:

```bash
node scripts/eval-replies.mjs   # GEMINI_API_KEY from .dev.vars
```

It generates a reply for each non-spam comment in the eval set (calls ~2 s apart) and fails if any Gemma reply that would be posted fails the validator.

## What Phase 5 adds

Cron jobs ([src/cron.ts](src/cron.ts)). Cron only cleans up; it never sends a DM itself.

| Schedule (UTC) | Job |
|---|---|
| `*/15 * * * *` | **Reconciler**: rows older than 6.5 days → `expired`. Rows stuck in `sending` for over 10 min → `pending`. `pending` rows with no message in flight (untouched for 16 min, longer than any retry delay) → requeued, oldest first, no more than the hourly DM budget has room for. Nothing is requeued while paused. Then, also only while not paused, it requeues Reel analyses that lost their worker or message, and looks for new Reels. |
| `0 * * * *` (or `POST /admin/sweep` to run it now) | **Polling sweep**: for each enabled Reel, reads its comments 50 at a time, up to 10 pages, stopping at the first page with a comment already in D1, and queues any it hasn't seen from the last 6.5 days. Catches missed webhooks. |
| `30 3 * * *` (09:00 IST) | **Token refresh** when under 15 days are left (or the expiry is unknown), saving the new token and expiry in KV. If Meta rejects the token, sending pauses. Then the **daily summary**. |

- **Dead letters**: consumers on `comments-dlq` and `replies-dlq` copy each dead message into the `dead_letters` table (migration `0002`), so the summary can count them and `/admin/replay-dlq` can replay them.
- **Kill switch**: the `paused` KV key stops DMs, public replies, the sweep and requeueing. An expired token or permission error of the server's own account sets it too, but then it stops only that account. `POST /admin/resume` clears it, and the reconciler picks up everything that was held.
- **Alerts**: pauses, spam blocks, token-refresh failures, rate limits (Instagram DMs, public replies, the Gemini Decisions API), Decisions API failures, messages landing in a DLQ, unhandled errors in any handler, and the daily summary are logged with `alert: true`. If you set `SLACK_WEBHOOK_URL` they also go to that Slack channel, and if you set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, to that Telegram chat. Alerts that can fire once per message (rate limits, API failures, DLQ, crashes) reach Slack/Telegram at most once per 15–30 minutes per kind; every occurrence is still logged.
- **Slack setup**: create a Slack app at api.slack.com/apps → *Incoming Webhooks* → turn on → *Add New Webhook to Workspace* → pick the channel, then `npx wrangler secret put SLACK_WEBHOOK_URL` and paste the `https://hooks.slack.com/services/...` URL.
- A comment retried after a crash now reuses its own one-DM-per-user reservation, so it is no longer marked `duplicate_user`. `DM_PER_HOUR = "0"` now stops DMs (it used to fall back to 600).

```bash
npx wrangler secret put SLACK_WEBHOOK_URL    # optional
npx wrangler secret put TELEGRAM_BOT_TOKEN   # optional
npx wrangler secret put TELEGRAM_CHAT_ID     # optional
npm run db:migrate:remote                    # applies 0002_dead_letters.sql
```

**Phase 5 done when:** killing the consumer mid-batch loses nothing, and an expired token pauses cleanly. Both are covered by tests in [test/cron.test.ts](test/cron.test.ts). Against Meta, still to confirm: whether the comments endpoint returns newest first (the sweep's early stop depends on it, plan §15.5), and the token-refresh response.

## Public replies only, for now

`DMS_ENABLED` is `"false"` in [wrangler.jsonc](wrangler.jsonc): nobody is DM'd. Every comment is still classified, and a link request (sure or unsure) gets a public reply like any other comment, so "Part 2 kab?" gets "working on it, coming soon". Set it to `"true"` to turn link DMs on, for every account's Reels that have a `dm_template` ([what to check first](docs/VPS_RUNBOOK.md#closed-alpha-turning-dms-on)).

## Liking comments (off)

Off by default (`LIKES_ENABLED = "false"`): Meta allows comment likes only for an Instagram account linked to a Facebook Page, and @justmoodbites has none yet. To turn it on, link a Page, store `fb_token` as below and set `LIKES_ENABLED = "true"`. While it's off, nothing below happens and the Decisions call doesn't ask the like question.

When on, the Decisions API call that sorts each batch of comments also asks, for each comment, whether you'd want to like it ([src/decisions.ts](src/decisions.ts), `LIKE_CRITERIA`). Praise, emotion, agreement, personal stories, questions and "Part 2" requests are liked. Spam, insults, "fake/copied story" comments, tag-only comments and anything unclear are not. A like is a public endorsement, so only a probability of 0.7 or more counts. The like goes out 5–60 s later through the public-replies queue, one at a time (Meta locks an account for an hour after 50 like requests in 5 seconds). `like_status` and `like_score` on each comment show what happened, and `/admin/stats` counts them. In `DRY_RUN`, likes are recorded as `dry_run`.

Meta has comment likes only in the Instagram API **with Facebook Login** (`POST graph.facebook.com/v27.0/{ig_user_id}/likes`, permissions `instagram_basic` and `instagram_manage_engagement`), so it needs its own token, next to the Instagram Login one:

```bash
npx wrangler kv key put --binding TOKENS --remote fb_token '{"access_token":"<long-lived Facebook user token>","ig_user_id":"<Instagram account id>","expires_at":<ms>}'
npx wrangler secret put FB_APP_ID       # optional: renew the token daily
npx wrangler secret put FB_APP_SECRET   # optional
```

Without `fb_token` comments are still judged, but marked `skipped`. A token Meta rejects stops likes only (KV key `likes_paused`; delete it after storing a new token), never replies. Asking the like question makes each Decisions call about 1.6 times the input tokens, which matters on the free tier's 50,000 tokens per minute only for very busy Reels.

## New Reels and their analysis

Instagram sends no webhook for a new post. The first comment on a Reel we don't know makes the comments consumer look it up and add it at once; photos, old posts and other accounts' posts are ignored. The 15-minute cron and the hourly sweep find the Reels nobody has commented on yet ([src/discover.ts](src/discover.ts)):

1. Any Reel from the last 6.5 days that isn't in `reels` yet is added with **public replies on, no DMs** (no link is known yet) and the caption as its script. You get an alert. To DM a link on it, set it: `POST /admin/reels {"media_id": "...", "keywords": [...], "dm_template": "..."}`.
2. Its analysis goes on the `analyze-reel` queue ([src/analyze.ts](src/analyze.ts)). Gemini (`GEMINI_VIDEO_MODEL`) watches the video and answers with JSON ([src/analysis.ts](src/analysis.ts)): voiceover, on-screen text, summary, story, lesson, topics, language, and the **call to action** it found. The script for public replies is built from it.
3. A "comment X and I'll DM it" call to action is saved in `ctas` as a draft: off, without a DM text, and not used to judge comments until the creator saves it.

| `analysis_status` | |
|---|---|
| `queued`, `fetching`, `analyzing` | On its way. A failed try is repeated after 1 min, 5 min, 30 min, 2 h and 6 h. |
| `ready` | Analysed from the video, or from a script the Reel already had. |
| `needs_input` | We can't watch it: Instagram gives no `media_url` for Reels with licensed audio, or the video is too big or unreadable. It is analysed from its caption meanwhile, and you get an alert. Upload the video or push the script (both below). |
| `failed` | All tries used up (alert). `POST /admin/reels/:media_id/analyze` starts over. |

Videos are streamed to Gemini in 8 MB chunks and deleted there after the analysis (if that fails, Gemini deletes them itself after 48 hours); we keep no copy. They only come from Instagram's API or from you, unless you turn on the fallbacks below.

**Fallbacks for Reels without a `media_url` (off).** With `REEL_FALLBACKS_ENABLED = "true"`, such a Reel first goes to our yt-dlp downloader (`DOWNLOADER_URL`, `DOWNLOADER_TOKEN`; the video-downloader repo), then to Supadata (`SUPADATA_API_KEY`), and only then to `needs_input`. While the setting is off nothing is sent to either, even with their keys set. If they are only down, the Reel is retried like any failed try. A Reel that already has a script (yours or Supadata's) doesn't use them. Keep it to your own account: Instagram's Terms don't allow collecting content outside the API, so it must never run for other creators.

```bash
curl -X POST "$WORKER/admin/reels/<media_id>/video" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: video/mp4" --data-binary @reel.mp4
```

Check the analysis against real Reels (`fixtures/eval-reels.json`) with `node scripts/eval-reels.mjs`; set `IG_TOKEN` to let it watch the videos, and add `--full` to fail when fewer than 30 Reels are labelled.

To use your own script instead (never overwritten by Gemini's), push it from your script file. It takes the `## Voiceover` / `## Script` section and `## Caption`, or one part of a series file with `--part N`:

```bash
WORKER=https://insta-dm.<you>.workers.dev ADMIN_TOKEN=... \
  node scripts/push-script.mjs ../makable-videos/video-scripts/baagh-ka-pyaar.md <media_id>
node scripts/push-script.mjs ../makable-videos/video-scripts/dosti-series.md <media_id> --part 2
```

**Reply rules** ([src/voice.ts](src/voice.ts), `REPLY_RULES`): replies are in your (male) Hinglish voice, and a reply with female first-person forms ("batati hoon") is rejected; "Part 2 kab aayega?" gets "working on it, releasing soon"; "this story is fake/copied" gets "it's taken from a real story, and it has a lesson". Tag-only comments ("@friend") get no reply.

## Admin API (Phase 6)

Every request needs `Authorization: Bearer $ADMIN_TOKEN`. Without the secret set, `/admin/*` answers 503.

| Endpoint | What it does |
|---|---|
| `GET /admin/stats?hours=24` | Counts by DM and reply status in the window, DMs in the last hour, budget left, dead letters per queue, dry-run flag, and the 24 h summary (token days left, paused, oldest pending). |
| `GET /admin/reels` | All Reels with parsed keywords and FAQ, and where their analysis stands. |
| `GET /admin/reels/:media_id` | One Reel with its analysis and its call to action. |
| `POST /admin/reels/:media_id/analyze` | Analyse it (again). |
| `POST /admin/reels/:media_id/video` | Upload the video of a Reel we can't watch: the file is the body, at most 100 MB, with its `Content-Type` (`video/mp4`). |
| `POST /admin/reels` | Add a Reel (`media_id`, `keywords`, `dm_template` required; `title`, `faq`, `script`, `public_reply_rate`, `max_thread_replies` (1–50, or null for the default), `enabled` optional) or update one (send only what changes). `dm_template` is at most 980 characters, or 1,000 when the account has "Sent automatically" switched off, `script` at most 4,000. |
| `POST /admin/reels/:media_id/disable` · `/enable` | Turn one Reel off or on. |
| `GET /admin/review` | Comments waiting for your decision, oldest first, with hours left before the 6.5-day DM window closes. |
| `POST /admin/review/:comment_id` | `{"action": "dm"}` queues the DM, which still respects the budget, one DM per person, pause and dry run, without being classified again. `{"action": "skip"}` drops it. |
| `POST /admin/pause` · `/resume` | Kill switch. `{"reason": "..."}` is optional. |
| `POST /admin/replay-dlq` · `/discard-dlq` | Requeue or delete up to `limit` (default and max 100) dead letters. Replaying is safe to repeat. |

```bash
npx wrangler secret put ADMIN_TOKEN   # e.g. the output of: openssl rand -hex 32
export WORKER=https://insta-dm.<you>.workers.dev
export ADMIN_TOKEN=...

curl -s -X POST "$WORKER/admin/reels" -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"media_id":"<media id>","title":"Goa stays","keywords":["link","list"],"dm_template":"Here you go: https://...","faq":{"best_month":"October to March"},"public_reply_rate":0.7}'

curl -s -X POST "$WORKER/admin/reels" -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"media_id":"<media id>","script":"Rohan aur Kabir bachpan ke dost hain..."}'

curl -s "$WORKER/admin/stats" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -s "$WORKER/admin/review" -H "Authorization: Bearer $ADMIN_TOKEN"
curl -s -X POST "$WORKER/admin/review/<comment id>" -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"action":"dm"}'
curl -s -X POST "$WORKER/admin/pause" -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"reason":"checking something"}'
curl -s -X POST "$WORKER/admin/resume" -H "Authorization: Bearer $ADMIN_TOKEN"
```

A Reel change reaches the webhook's Reel cache within 60 seconds.

## Running on a VPS (Node + Postgres)

The same code also runs on a VPS: Node, Postgres 18, pg-boss for the queues and crons, pgBackRest for continuous backups to R2. `server/` holds small adapters that give `src/` its D1, KV and Queue bindings on Postgres, so nothing in `src/` is Worker-only. Setup, the shadow run next to the Worker, and cutover: [docs/VPS_RUNBOOK.md](docs/VPS_RUNBOOK.md).

```bash
npm run build:server                       # dist/main.js: migrate | api | worker | kv-put
TEST_PG_ADMIN_URL=postgres://postgres:devsuper@localhost:55432/postgres npm run test:node
```

`SHADOW_WEBHOOK_URL` (Worker secret, optional) copies every webhook to the VPS while both run.

## Instagram onboarding (Makable DM, Unified Login)

[src/onboarding.ts](src/onboarding.ts) lets any Instagram professional account connect itself to the **Makable DM** Meta app, which is what App Review needs to see. It uses the **Instagram API with Unified Login**: Meta no longer offers "API setup with Instagram login" to new apps. Creators log in with Instagram or Facebook (Facebook Login for Business), pick their business portfolio (Meta can create one) and the Instagram account to share. No Facebook Page is needed.

| Route | |
|---|---|
| `GET /connect` (and `/`) | "Continue with Instagram" page, listing what the app will do |
| `GET /auth/instagram` | redirects to `facebook.com/dialog/oauth` with `config_id`, `prompt=login` and a one-time `state` (KV + cookie) |
| `GET /auth/instagram/callback` | code → Business Integration System User Access Token (`graph.facebook.com/oauth/access_token`, Meta app secret) → `/me?fields=client_business_id` → `/me/assigned_instagram_accounts` → `POST /{ig-id}/subscribed_apps` (`comments`) → one `accounts` row per shared account → imports their recent Reels → `/app` for the first |
| `GET /account` | the connected account (picture, @username, permissions, webhook status), behind a signed 30-day session cookie |
| `POST /account/disconnect` | unsubscribes webhooks and deletes every account of that connection: token, Reels, comments, settings (same-origin only). The server's own Reels (`IG_USER_ID`) stay |
| `POST /auth/instagram/deauthorize`, `POST /auth/instagram/data-deletion` | Meta's callbacks: verify `signed_request` and delete the account with its data |

The token belongs to the creator's business portfolio, covers every account they shared, never expires (the configuration says so), and is used on `graph.facebook.com` with the Instagram account ID in the path. It stops working if they remove the app from their portfolio; then they connect again.

Meta app settings (Makable DM, app `1251014617275139`):

- Instagram API → API setup with Unified login: configuration **Makable DM creator connect** (`1146801281448686`, Instagram Login Compatible): `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`; one Instagram account, required; system-user token, never expires. Redirect URL `https://insta.makable.tech/auth/instagram/callback`.
- Facebook Login for Business → Settings: deauthorize callback `https://insta.makable.tech/auth/instagram/deauthorize`, data deletion request URL `https://insta.makable.tech/auth/instagram/data-deletion`.

`LOGIN_APP_ID` and `LOGIN_CONFIG_ID` are in `wrangler.jsonc`. Then:

```bash
npx wrangler d1 migrations apply insta-dm --remote   # accounts table (0006) and client_business_id (0007)
npx wrangler secret put LOGIN_APP_SECRET   # Makable DM → App settings → Basic → App secret
npx wrangler secret put SESSION_SECRET     # any long random string
npx wrangler secret put TOKEN_ENC_KEY      # openssl rand -base64 32
```

Without them `/connect` answers 503.

`TOKEN_ENC_KEY` encrypts creators' tokens in the database (AES-256-GCM, [src/token-crypto.ts](src/token-crypto.ts)). Keep a copy in your password manager and never next to a database backup: without it every creator has to connect again. Tokens saved before there was a key still work, and the 15-minute cron encrypts them.

### Several accounts (phase 2)

Connected creators' comments go through the same pipeline as the server's own account (`IG_USER_ID`), each with the Reel owner's token, ID, username, voice, pause and DM limit (`loadAccount` in [src/accounts.ts](src/accounts.ts)).

- **Webhook:** each entry goes to the account in `entry.id`. Deliveries signed with `LOGIN_APP_SECRET` (Makable DM) count for connected accounts only, ones signed with `IG_APP_SECRET` for the server's own account only. Anything else in a signed delivery is dropped. Set Makable DM's webhook callback to the same `/webhook` URL and `WEBHOOK_VERIFY_TOKEN`.
- **DM limit:** counted per account. A connected account gets 200 an hour unless the creator sets another number; `DM_PER_HOUR` is the most any account can have, and the server's own default.
- **Token errors** (190 or a missing permission) pause that one account. For a creator it is the `accounts` row (`paused_by = 'token'`), lifted by connecting again or resuming in the dashboard. For the server's own account it is the `paused` KV key with `account` in its value, lifted by `POST /admin/resume`. Any other value of that key is the kill switch and stops everyone.
- **Held comments** of a paused or over-limit creator stay `pending` and the reconciler requeues them.
- `REPLY_RULES` in [src/voice.ts](src/voice.ts) and likes are for the server's own account only.
- **On Postgres**, the dashboard's queries run as the role `insta_api`, which row-level security limits to the signed-in account and which can't read `access_token` ([server/migrations/006_multi_account.sql](server/migrations/006_multi_account.sql)). D1 has no such thing; there the `WHERE` clauses alone do it.

## Dashboard (phase 4)

A React app in [web/](web/), served under `/app` by [src/app-shell.ts](src/app-shell.ts), over the JSON API in [src/dashboard.ts](src/dashboard.ts) (its routes are listed at the top of that file). Same sign-in as `/connect`.

| Screen | |
|---|---|
| Welcome | first visit of a connected creator: language, first-person forms, tone, example replies |
| Reels | thumbnail, processing state, automation on/off, comments / DMs / replies |
| A Reel | the call to action we found and the DM it sends (with a preview), "Try it", what the AI understood, the script, public replies, activity |
| Review | comments we weren't sure about, with the time left to DM: Send DM or Skip |
| Settings | voice, hourly DM limit (it can only lower `DM_PER_HOUR`), the "Sent automatically" line under DMs, pause, disconnect and delete |
| Admin | only for the account in `IG_USER_ID`: accounts, counts, pause an account, stop all sending, replay dead letters |

- **Whose data:** `reels.ig_user_id` is the owner; `NULL` is the server's own account. Every `/api/reels/:id` route starts from `ownedReel()`, and `test/dashboard.test.ts` runs every route against another account's data. A new route in `ROUTES` is covered by that test automatically.
- **Saving a call to action** writes `ctas` and the Reel's `dm_template` (message + link), which is what the consumer sends, and only while `DMS_ENABLED` is on. The saved offer and "who should get it" become the question the Decisions API is asked; without them it gets the general one.
- **Exact keywords** (`ctas.strict_keywords`, empty by default): a comment that is one of them and nothing else gets the DM without the AI (`label_source = 'keyword'`). Any other word in it, and the AI decides.
- **Try it** ([src/try-it.ts](src/try-it.ts)) runs the real classifier and reply writer on a comment the creator types. Nothing is sent, posted or stored. 50 a day per account.
- **Review** holds comments at 0.50–0.80, and those the AI couldn't judge, until the 6.5-day DM window closes; then they become `expired`. An approved one goes through the normal DM path.
- **Pausing in the dashboard** holds DMs as `pending` rows (the reconciler requeues them after resume) and skips public replies. The kill switch (KV `paused`) is separate. If the server's own account is disconnected while paused, it stays paused until it is connected again and resumed, or until `POST /admin/resume`.
- A creator can start at most 30 analyses a day.
- **Check for new comments** (a Reel's Activity) runs the hourly sweep for that Reel now. Meta sends comment webhooks only to apps with Advanced Access, so before App Review this is how comments are found within seconds.
- **After 90 days** the daily cron erases comment text, usernames and commenter IDs ([src/retention.ts](src/retention.ts)), as the privacy policy says. Counts stay.

App Review: [docs/APP_REVIEW.md](docs/APP_REVIEW.md), and `node scripts/review-check.mjs` for the deployed site.

```bash
npm run build:web     # into dist/web; wrangler dev/deploy and the Docker image do this themselves
```

**Migrate before you deploy:** the code needs `accounts.dm_footer` (migration 0012). On the Worker, run `npm run db:migrate:remote` before `npm run deploy`; on the VPS `docker compose up` already migrates first, but a database made before phase 2 needs one step by hand (see "Upgrading to several accounts" in [docs/VPS_RUNBOOK.md](docs/VPS_RUNBOOK.md)).

## Legal pages and domain

`/privacy`, `/terms` and `/data-deletion` ([src/legal.ts](src/legal.ts)) are the URLs for the Meta app's Basic settings and App Review. The Worker is reached at `https://insta.makable.tech`: the `makable.tech` zone is in a different Cloudflare account, so a small Worker there, `makable-insta-proxy` ([deploy/insta-proxy/worker.js](deploy/insta-proxy/worker.js), deployed from the dashboard), owns that domain and forwards every request here. The Worker then sees its workers.dev address, so `PUBLIC_ORIGIN` in `wrangler.jsonc` says which one visitors use; the login URL sent to Meta is built from it. Keep `workers_dev` on (the default while `wrangler.jsonc` has no `routes`): the proxy and the Instagram webhook use the workers.dev URL.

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
npx wrangler queues create public-replies
npx wrangler queues create replies-dlq
npx wrangler queues create analyze-reel
npx wrangler secret put IG_APP_SECRET
npx wrangler secret put WEBHOOK_VERIFY_TOKEN
npx wrangler secret put IG_USER_ID
npm run deploy                # provisions the D1 database on first deploy
npm run db:migrate:remote
```

To update a Worker from before Reel analysis v2, create the `analyze-reel` queue and run `npm run db:migrate:remote` **before** `npm run deploy`.

Then add your Reel with `POST /admin/reels` (below). Paste `https://<worker>/webhook` into the Meta app's webhook settings and subscribe to the `comments` field.

**Phase 1 done when:** a test comment shows up in D1 (`npx wrangler d1 execute insta-dm --remote --command "SELECT * FROM comments"`), and a repeated delivery doesn't add a second row.
