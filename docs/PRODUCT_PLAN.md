# insta-dm as a product: implementation plan (pilot for 1,000 creators)

Status: draft, 2026-12-17. The single-account design is in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md); this plan builds on it.

## 0. What changes, in one paragraph

Today one Worker serves one Instagram account (`IG_USER_ID`, `IG_USERNAME`, the token in KV, the voice in `src/voice.ts`). The product lets any creator **sign in with Instagram**, which also connects the account. They get a **dashboard**: their Reels, each one's processing state, what the AI understood (summary, story, lesson), the **call to action it found** ("Comment COURSE and I'll DM it"), and a place to edit that CTA and the DM it sends. Comments are still judged by **intent, not keywords**, and DMs (Private Replies) are turned on. It runs on the Hostinger VPS with Postgres, and is built to pass **Meta App Review** for Advanced Access.

---

## 1. Decisions and answers

### 1.1 Is Cloudflare too weak for 1,000 users?

Not really. Workers, Queues (5,000 msg/s, 25 GB backlog per queue) would carry 1,000 creators. The weak spots are:

- **D1**: one SQLite database, one writer, 10 GB cap. A multi-tenant dashboard with per-account queries and 90 days of comments pushes it.
- **Long video jobs**: a Worker has 128 MB of memory, and video analysis runs ~1–2 min per Reel. It's done two per cron run today.
- **Cost predictability and one place to debug**, now that the downloader already lives on the VPS.

So moving is a reasonable choice, not a forced one. **Decision: move to the VPS, keep Cloudflare in front of it** (proxied DNS, TLS, DDoS protection; the VPS opens only 443, and only to Cloudflare's addresses).

### 1.2 How big a queue? No, you don't need GBs

The queue only has to hold work that's **ready to run now**. The backlog lives in Postgres as rows with `dm_status = 'pending'`, exactly as today (the reconciler requeues them). That's what keeps the queue small.

| Volume assumption (pilot) | Value |
|---|---|
| Creators | 1,000 |
| Comments per creator per day (average, long tail) | ~100 → **~100k comments/day**, ~1.2/s average |
| Burst (one Reel goes viral) | 50–100 comments/s for minutes, from one account |
| Job size in the queue | ~1–3 KB (ids + metadata; text stays in the comments table) |

Worst realistic case: 20 accounts with a viral Reel at once, each with 20k comments waiting = 400k jobs × 3 KB ≈ **1.2 GB**. But a viral account can only send its hourly DM budget anyway, so those comments should wait as `pending` rows, not as queue jobs. With that rule the queue rarely holds more than a few thousand jobs: **tens of MB**.

**Decision: no Redis.** Use a Postgres-backed queue (**pg-boss**): retries, delays, cron schedules, dead letters, and a job can be created in the same transaction as the comment row. One stateful service to back up instead of two. At ~10–100 jobs/s Postgres is nowhere near its limit. Redis + BullMQ only makes sense past ~1,000 jobs/s.

What matters more than size is **fairness**: one viral account must not starve the other 999. Every job carries `account_id`, and each account has its own DM and reply budget (section 4.4). Two rules make that hold, because today's webhook queues every comment and the consumer only then checks the budget (over-budget messages retry):

- **Gate before the queue, per budget.** The webhook always stores the comment row. It enqueues a comment job only while the account is active and has fewer than N comment jobs open (a cheap count; it bounds a burst, not DMs). Each budget is then checked where its work starts, after classification: a comment that needs a DM and finds the hourly **DM budget** spent keeps `dm_status = pending` for the reconciler, while its public reply is queued at once against the separate **public reply** limit (section 4.4). So a reply-only comment never waits for DM budget, a burst becomes rows rather than jobs, and over-budget work waits as rows instead of retrying.
- **Fair scheduling.** Comment and DM jobs carry `group: { id: account_id }` with a per-group concurrency limit (pg-boss 12), so a worker never runs more than one or two jobs of the same account at once while others wait. The reconciler releases `pending` rows round-robin across accounts, at most N per account per run.

### 1.3 Which Hostinger VPS

| | KVM 2 | KVM 4 |
|---|---|---|
| vCPU / RAM / NVMe | 2 / 8 GB / 100 GB | 4 / 16 GB / 200 GB |
| Fits the pilot? | Yes. The work is waiting on Instagram and Gemini, not CPU. | Headroom for the yt-dlp service, Postgres cache, and staging on the same box |

Check current specs on Hostinger. **Start on KVM 2; upgrading is in place.** Videos aren't stored: they stream from Instagram to Gemini's Files API and are deleted.

Disk: one comment row with indexes ≈ 2 KB → 100k/day ≈ 200 MB/day. With **90-day retention of comment text** (section 6.3) that's ~18 GB. Plenty of room on 100 GB.

### 1.4 Stack

| Part | Choice | Why |
|---|---|---|
| Runtime | Node 22 + TypeScript | Most of `src/` is plain `fetch` + TS and ports as is |
| HTTP | **Hono** on Node | Same framework style as Workers; webhook, dashboard API and OAuth in one app |
| Database | **Postgres 18** (newest major that pg-boss and postgres.js support) | Multi-tenant queries, JSONB for analysis, row-level security. Setup in 1.5 |
| Queue + cron | **pg-boss** | Replaces Cloudflare Queues, DLQs and cron triggers |
| Dashboard | **React + Vite** SPA, served by the same Hono app | One deploy; Next.js isn't needed for a logged-in dashboard |
| Process manager | Docker Compose: `api`, `worker`, `postgres`, `downloader` (optional, see 6.2) | Restarts, logs, one-command deploys |
| Edge | Cloudflare proxied DNS → Caddy on the VPS | TLS, DDoS; only 443 open, and only to Cloudflare's addresses (to our own zone with origin pulls: runbook, 4.1). No Tunnel for now |
| Errors | Sentry (free tier) + the existing Slack/Telegram alerts | |
| Backups | **pgBackRest** to Cloudflare R2: continuous WAL archiving + weekly full backup, kept 14 days; test a restore monthly | Minutes of data at risk, not a day (1.5) |

`api` and `worker` are separate processes from one codebase, so a slow Gemini call never delays the webhook's 200.

### 1.5 Postgres setup on one VPS

**Version.** Postgres 18: 17 cut VACUUM's memory use and 18 added asynchronous I/O, both useful for a queue table that churns all day. Pin the image to a major version (`postgres:18`) so updates are minor ones only.

**Backups: point-in-time recovery, not nightly dumps.** A dump loses up to a day: newly connected creators' tokens (they'd have to reconnect) and recent `dm_recipients` rows. Meta refuses a second Private Reply to the *same* comment, but a lost `dm_recipients` row lets a person who commented twice get a second DM. pgBackRest streams WAL to R2 continuously, so a restore loses minutes.
- The token encryption key is kept **outside the VPS and outside the backups** (a password manager, plus a sealed copy for you). Without it every `token_enc` in a restored backup is unreadable; with it in the backup, the backup leaks every token.
- Restore drill monthly to a scratch container, and once before the pilot.

**Bloat.** pg-boss updates job rows all the time and the retention job deletes old comments, so autovacuum must keep up:
- `pgboss.job` and `comments`: `autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_analyze_scale_factor = 0.01` (per table). Keep pg-boss's completed-job retention short (1 day) and its archive off or short.
- The 90-day purge runs nightly **in batches of ~5,000 rows** so it never makes one big WAL spike. It deletes the row, or blanks `text`/`username` where we keep counts.
- **No partitioning for the pilot.** At ~100k rows/day the table stays around 9M rows; batched deletes and autovacuum handle that. A partitioned table also can't keep `comment_id` alone as its primary key (the partition key must be part of every unique key), and that key is what makes a duplicate webhook a no-op. Revisit near ~50M rows.

**Memory on the 8 GB box** (Docker Compose):

| | Limit |
|---|---|
| `postgres` | `shared_buffers = 2GB`, `effective_cache_size = 5GB`, `work_mem = 16MB`, `max_connections = 50` |
| `api` | `mem_limit: 1g`, pool of 10 connections |
| `worker` | `mem_limit: 1.5g`, pool of 15 connections (pg-boss's own pool counted in) |
| `downloader` (if kept for your own account) | `mem_limit: 1g` |
| host | 2 GB swap file; Postgres gets `oom_score_adj = -500` so the kernel kills a Node container first |

Video uploads (the `needs_input` fallback) are **streamed** straight to Gemini's Files API in 8 MB chunks, never stored on the VPS or held whole in memory, and capped at 100 MB.

**Tenant isolation in the database**, on top of `WHERE account_id = $1` in the code:
- Three roles: `migrator` owns the tables and runs migrations; `app_api` and `app_worker` are non-superusers with only the grants they need.
- **Row-level security** on every tenant table for `app_api`: each request runs in a transaction that starts with `SET LOCAL app.account_id = '<session account>'`, and the policy is `account_id = current_setting('app.account_id')::uuid` (on `accounts` itself: `id = current_setting('app.account_id')::uuid`). A dashboard route that forgets its `WHERE` returns nothing instead of another creator's data. `FORCE ROW LEVEL SECURITY` so it holds even if the role setup slips.
- **Requests without a session** get their account from an identity they have already proved, never from the request body:
  - *Signed webhooks*: after the HMAC check, `account_for_ig_user(entry.id)` (`SECURITY DEFINER`, returns only `accounts.id` and status) resolves the account; the handler then sets `app.account_id` to it and continues under RLS like a dashboard request.
  - *First OAuth callback*: after the code exchange and `/me`, `upsert_account_from_oauth(ig_user_id, username, …, token)` (`SECURITY DEFINER`) creates or updates that one account row, stores the token and returns its `id`; the session is created from that `id`.
  - *Meta's deauthorize / data deletion callbacks*: after the `signed_request` check, `delete_account_by_app_user(app_user_id)` (`SECURITY DEFINER`).
  Each function does one thing for one verified identity, and `app_api` gets `EXECUTE` on these three only.
- `app_api` has **no grant on `accounts.token_enc`** (column-level grant). Only `app_worker` and the OAuth callback's code path (a narrow function `store_token()`, `SECURITY DEFINER`) touch tokens.
- `app_worker` works across accounts by design, so no RLS there; every job still loads its account first and passes `account_id` on.
- **As built (phase 2):** the api process also serves the webhook, login and `/admin/*`, which work across accounts, so it logs in as `insta_app` and switches to a no-login role, `insta_api`, for each dashboard request's transaction. Row-level security applies to that role. The separate login role and the `SECURITY DEFINER` functions above were not built: they need those routes in a process of their own.
- A test in CI: for each dashboard route, sign in as account A and assert nothing of account B comes back.

---

## 2. Architecture

```
Instagram ──webhook──▶ Cloudflare (DNS) ─▶ caddy ─▶ api (Hono)
                                                    ├─ POST /webhook: verify signature, route by entry.id → account, insert, enqueue
                                                    ├─ /auth/instagram/*: Unified Login (connect = sign in)
                                                    ├─ /api/*: dashboard API (session cookie, scoped to one account)
                                                    ├─ /auth/instagram/deauthorize, …/data-deletion: Meta callbacks
                                                    └─ static dashboard (React)
Postgres ◀──────────────────────────────────────────┘
   ▲  pg-boss jobs
worker ──┬─ classify      (Decisions API, batched per Reel)
         ├─ dm            (Private Reply, per-account budget)
         ├─ public-reply  (Gemma, validator, thread context)
         ├─ analyze-reel  (Gemini watches the video → summary + CTA)
         └─ cron: discover Reels, polling sweep, reconciler, token refresh, retention purge, daily summary
```

The webhook handler stays as it is today: verify `X-Hub-Signature-256`, never call Instagram or Gemini, return 200 fast. The only new step is looking up the account by `entry[].id`.

---

## 3. Data model (Postgres)

Every existing table gets `account_id`, and every query filters on it.

```sql
accounts (
  id               uuid PRIMARY KEY,
  ig_user_id       text UNIQUE NOT NULL,     -- entry.id in webhooks
  username         text NOT NULL,            -- replaces IG_USERNAME
  account_type     text,                     -- BUSINESS | MEDIA_CREATOR
  token_enc        bytea NOT NULL,           -- AES-256-GCM, key from env, never logged
  token_expires_at timestamptz,
  scopes           text[],
  status           text NOT NULL,            -- active | paused | token_invalid | disconnected
  paused_reason    text,
  dm_per_hour      int  NOT NULL DEFAULT 200,
  dms_enabled      bool NOT NULL DEFAULT false,
  voice            jsonb,                    -- persona, language, gendered forms, example replies (was src/voice.ts)
  created_at, updated_at timestamptz
)

reels (
  account_id, media_id PRIMARY KEY (account_id, media_id),
  permalink, caption, thumbnail_url, posted_at,
  analysis_status  text,  -- queued | fetching | analyzing | ready | needs_input | failed
  analysis         jsonb, -- see 5.1
  analysis_error   text,
  script, script_source,  -- as today
  automation_on    bool,  -- was enabled
  public_reply_rate, max_thread_replies, faq jsonb -- as today
)

ctas (
  id, account_id, media_id,
  source          text,   -- detected | edited | manual
  offer           text,   -- "my free Notion course"
  intent          text,   -- "people asking to get the course"
  example_phrases text[], -- "COURSE", "send", "link pls" (context for the model, never a filter)
  strict_keywords text[], -- optional: an exact match also counts (ManyChat-style), off by default
  dm_message      text,   -- fixed text the creator wrote or approved; the AI never writes the DM
  dm_link         text,
  enabled         bool,
  updated_at
)

comments, dm_recipients, threads, dead_letters  -- as today + account_id
sessions (id, account_id, expires_at)
audit_log (account_id, actor, action, detail jsonb, at)  -- settings changes, pauses, deletions
```

`dm_recipients` becomes unique on `(account_id, media_id, user_id)`.

---

## 4. Backend work

### 4.1 Port the Worker to Node (single tenant, same behaviour)

Replace bindings with small adapters so the logic files barely change:

| Today | On the VPS |
|---|---|
| `env.DB` (D1) | `db` (postgres.js); SQL ports almost 1:1, `ON CONFLICT DO NOTHING` included |
| `env.TOKENS` (KV) | `accounts` row (token, pause flag) |
| `COMMENTS_Q`, `REPLIES_Q`, DLQs | pg-boss queues `comments`, `public-replies`, with `deadLetter` |
| `msg.retry({delaySeconds})` | `boss.send(..., {startAfter})` |
| cron triggers | `boss.schedule(...)` |
| `max_concurrency: 1` (made the DM budget lock-free) | **reserve, commit, then send.** One short transaction locks the account's budget row (`SELECT … FOR UPDATE`), checks and increments the hour's count, and inserts the `dm_recipients` row with `status = 'sending'` (its unique key blocks a second DM to the same person); it commits before the call to Meta, so the reservation survives whatever happens next and no lock is held across the network. Then send, then mark it `sent`. A send Meta rejects releases the slot and deletes the reservation. A reservation left in `sending` (crash, or a timeout where the DM may have gone out) is **never sent again automatically**: the reconciler marks it `unknown` for review on the dashboard, because a second DM is worse than a missed one. (`singletonKey` alone doesn't serialize jobs on a `standard` queue.) |

Set up Postgres as in 1.5 from the first day (roles, pgBackRest, autovacuum settings, memory limits): it's cheaper now than after creators' data is in it. Run it against your own account in `DRY_RUN` next to the live Worker for a few days and compare decisions. Port the vitest suite: the `@cloudflare/vitest-plugin` tests become plain vitest with a Postgres test container.

### 4.2 Multi-tenancy

- Remove `IG_USER_ID`, `IG_USERNAME`, `ig_token`, `paused` from env/KV. Every job carries `account_id`; handlers load the account first.
- `voice.ts` becomes per-account settings with today's file as the default template. The off-voice check (`OFF_VOICE_RE`) only applies when the creator picks male first-person forms.
- Global kill switch (you) + per-account pause (the creator, or automatic on token errors 190/permission).
- Alerts: creator-facing ones (token expired, Reel needs your input, spam block) go to the dashboard and email. Operator alerts (DLQ, crashes, Gemini quota) stay on Slack/Telegram.

### 4.3 Instagram API with Unified Login (connect = sign in)

Meta no longer offers "API setup with Instagram login" to new apps (seen on the Makable DM app, 2026-12-17); new integrations use the **Instagram API with Unified Login**, built on Facebook Login for Business. It needs no Facebook Page. The creator logs in with Instagram or Facebook and picks a **business portfolio** (Meta can create one in the flow) and the Instagram account to share. Done in [src/onboarding.ts](../src/onboarding.ts).

1. "Continue with Instagram" → `https://www.facebook.com/dialog/oauth?client_id=<Meta app ID>&config_id=<configuration>&redirect_uri=…&response_type=code&override_default_response_type=true&prompt=login&state=<csrf>`. The configuration (**Makable DM creator connect**, `1146801281448686`) fixes the permissions: `instagram_basic`, `instagram_manage_comments`, `instagram_manage_messages`, and one Instagram account, required.
2. Callback: verify `state`, exchange `code` at `graph.facebook.com/oauth/access_token` with the **Meta** app ID and secret. The result is a Business Integration System User Access Token: it belongs to the creator's portfolio, covers every account they shared, and never expires (configuration setting).
3. `GET /me?fields=client_business_id` (stored: needed to manage or refresh the token) and `GET /me/assigned_instagram_accounts?fields=id,username,name,profile_picture_url` → one `accounts` row per shared account; create a session (httpOnly, Secure, SameSite=Lax cookie).
4. `POST graph.facebook.com/{ig_user_id}/subscribed_apps?subscribed_fields=comments` so webhooks for this account reach us. Not `messages`: we tell creators we never read their inbox.
5. Import the last 6.5 days of Reels and queue their analysis.
6. Only professional accounts (Business or Creator) can be shared. A personal account gets a page explaining how to switch, free, in the Instagram app.

All API calls go to `graph.facebook.com` with the Instagram account ID in the path (`/me` is the system user, not the account). No refresh job: a token stops working only if the creator removes the app from their portfolio or moves the account; error 190 then marks the account `token_invalid`, pauses it, and asks the creator to reconnect.

### 4.4 Limits per account (fairness)

| Limit | Per account | Global |
|---|---|---|
| Private Replies | `dm_per_hour`, default **200**, admin can raise. Today's code assumes Meta allows ~750/h; check Meta's current number before raising the default | — |
| Private Reply window | 7 days after the comment; we expire at 6.5 | — |
| Public replies | one at a time per account, 15–90 s random delay, `public_reply_rate` | worker concurrency ~10 |
| Meta app usage | read `X-App-Usage` / `X-Business-Use-Case-Usage`, slow that account above 80% | same headers, app level |
| Gemini | fair share: an account over its daily token budget gets classification only, no generated replies | paid-tier RPM/TPM |

A viral account's comments wait as `pending` rows; the reconciler releases them as its budget frees up, oldest first. Other accounts are unaffected.

### 4.5 Intent-based DMs (turn DMs on)

The Decisions API already judges each comment's intent. What changes is the question it's given, built from the Reel's CTA instead of one global `wants_link` (built; the label is still called `wants_link` in the code and the database):

```
The creator offers: "<cta.offer>".
Who should get it: "<cta.intent>".
The Reel asked people to comment phrases like: <example_phrases> (context, not a rule).
For each comment: wants_offer | question | spam | other
```

- Thresholds as today: ≥ 0.80 sends the DM, 0.50–0.80 goes to **Review** in the dashboard, lower takes the top label.
- `strict_keywords` (off by default): a comment that is the keyword and nothing else (case, emoji and punctuation aside) sends the DM without asking the model. Some creators will want ManyChat-style predictability; the intent model still filters "I don't need the course".
- The DM text is always the creator's `dm_message` + `dm_link`, never AI-written. One DM per person per Reel.
- `dms_enabled` per account starts off. The creator turns it on per Reel by saving a CTA.

---

## 5. Reel processing and the dashboard

### 5.1 Analysis output (one Gemini call per Reel, JSON schema)

Replace `TRANSCRIBE_PROMPT`'s free text with structured output (`responseSchema`):

```json
{
  "summary": "Two-line summary of the Reel",
  "voiceover": "every spoken word",
  "on_screen_text": "…",
  "story": "…",
  "lesson": "…",
  "topics": ["notion", "productivity"],
  "language": "hinglish",
  "cta": {
    "found": true,
    "type": "comment_for_dm",   // comment_for_dm | link_in_bio | follow | save_share | none
    "quote": "Comment COURSE and I'll send it to your DMs",
    "where": "voiceover",       // voiceover | on_screen | caption
    "offer": "free Notion course",
    "trigger_phrases": ["COURSE"],
    "confidence": 0.93
  }
}
```

The caption goes into the same call, since many CTAs live only there. If `cta.type == comment_for_dm`, a draft `ctas` row is created with `source = detected` and **DMs stay off until the creator adds the link and saves it**. The AI can find the CTA but can't know the link.

`script` (what Gemma reads for public replies) is built from `voiceover + on_screen_text + story + lesson`, capped at 4,000 characters as today.

### 5.2 Processing states the dashboard shows

| State | What the creator sees |
|---|---|
| `queued` / `fetching` / `analyzing` | "Processing your Reel…" with a spinner; the page polls every 5 s |
| `ready` | The summary, the CTA card, comment activity |
| `needs_input` | "We couldn't watch this Reel (licensed music). Upload the video or paste your script." Caption-based analysis is shown meanwhile |
| `failed` | Error in plain words + Retry |

Jobs: `discover` (every 15 min per account, plus right after connect) → `analyze-reel` (worker concurrency 3–5; ~1–2 min each).

### 5.3 Screens

1. **Sign in**: "Continue with Instagram", what we access and why (this text is also used for App Review).
2. **Onboarding**: account type check → pick voice (language; Hinglish/English; masculine/feminine/neutral first-person forms; 5–10 example replies, optional) → Reels imported.
3. **Reels**: grid with thumbnail, caption, status chip, automation on/off, comments / DMs sent / replies posted.
4. **Reel detail**:
   - *What the AI understood*: summary, story, lesson; voiceover and on-screen text collapsed; "Edit" (saves `script_source = manual`, never overwritten).
   - *Call to action*: detected quote, editable offer, intent description, example phrases, strict keywords, DM message + link with a live preview, on/off.
   - *Public replies*: on/off, reply rate, FAQ, thread reply limit.
   - *Try it*: paste a comment, see what would happen (label, confidence, DM yes/no, the public reply). Runs the real classify + generate in dry run, rate-limited to protect Gemini spend. This is what makes creators trust intent over keywords.
   - *Activity*: comments with label, action, reply text, and filters.
5. **Review**: comments in the 0.50–0.80 band, with hours left in the 7-day window; Send DM / Skip.
6. **Settings**: voice, DM cap, pause everything, disconnect, **delete my data**.
7. **Internal admin** (you only): accounts, usage, quotas, DLQ replay, pause an account. Replaces `/admin/*` bearer-token endpoints.

---

## 6. Meta App Review and policy

### 6.1 Access you need

| Permission | Used for | Shown in the screencast as |
|---|---|---|
| `instagram_basic` | profile, list of Reels, media URL for analysis | login, then the Reels grid |
| `instagram_manage_comments` | read comments, webhooks, post public replies | Activity tab; a comment arriving and getting a reply |
| `instagram_manage_messages` | Private Reply DM to a commenter | comment on a test Reel → DM arrives in the commenter's inbox |

Webhook field: `comments`. Not needed for the pilot: `messages`, content publishing, insights, ads permissions (Meta's default Unified Login configuration asks for them; ours doesn't), likes (they need a Facebook Page).

**Standard Access** only works for accounts with a role on the app (Instagram testers). **Advanced Access** (any creator) needs Business Verification + App Review, and the app in Live mode. **Comment webhooks also need Advanced Access and Live mode**, so until approval only the hourly sweep and the dashboard's "Check for new comments" find comments. So: run the closed alpha (sections 8, phase 5) with tester accounts while review is pending.

### 6.2 What would fail review or break the Terms today, and the fix

| Today | Problem | Fix |
|---|---|---|
| yt-dlp downloader with Instagram cookies, Supadata from the public URL (both kept, switched off by default) | Both collect Instagram content outside the API. Instagram's Terms forbid automated collection without permission, and it puts the app (and your cookies account) at risk. With 1,000 creators it would also be our scraping, on their behalf | **Neither for the product.** They stay in the code for your own account only, behind `REEL_FALLBACKS_ENABLED`, which is off. Use `media_url` from the API. When it's missing (licensed audio), state `needs_input`: the creator uploads the video file or pastes the script. Their own file, their consent |
| Free-tier Gemini | Google may use free-tier prompts to improve its products; that's other people's comments | Paid tier for everything. List Google as a subprocessor in the privacy policy |
| Bearer-token admin, secrets in env | fine for one person | sessions, per-account scoping, encrypted tokens, audit log |

### 6.3 Required before submitting

- [ ] **Business Verification** in Meta Business Manager (you have the documents). Do this first: it can take days to weeks.
- [x] App owned by the Makable business portfolio; Unified Login configuration with the three permissions; redirect URL `https://insta.makable.tech/auth/instagram/callback`; app icon, category, contact email.
- [ ] Deploy phases 2–6, then set the deauthorize and data deletion callback URLs under Facebook Login for Business → Settings.
- [x] **Privacy Policy** URL (`https://insta.makable.tech/privacy`): what data (profile, media, comments, commenter username and text), why, Google Gemini as processor, retention, deletion, contact.
- [x] **Terms of Service** URL (`https://insta.makable.tech/terms`).
- [x] **Deauthorize callback** (`/auth/instagram/deauthorize`, signed_request): mark the account disconnected, stop all jobs.
- [x] **Data deletion callback** (`/auth/instagram/data-deletion`): delete the account's data, return `{url, confirmation_code}` with a status page.
- [x] **Retention** ([src/retention.ts](../src/retention.ts)): comment text and usernames purged after 90 days (nightly, in batches; see 1.5), counts kept. Analysis kept while connected. Everything deleted within 30 days of disconnect (sooner is better).
- [ ] **Screencast per permission**, in English, showing login, where the permission is used, and the result in Instagram. A dashboard makes this easy: each permission is visible in-app.
- [ ] **Test account for reviewers** (a tester IG account + instructions), and a Reel with a CTA they can comment on.
- [x] Clear use-case text (per permission in [APP_REVIEW.md](APP_REVIEW.md)): "Creators connect their professional account. When someone comments on a Reel asking for what the creator offers, we send one Private Reply with the creator's own message and post a short public reply."

### 6.4 Product rules that keep us inside policy

- One Private Reply per comment, within 7 days, with text the creator wrote. No follow-up messages unless the person writes back (and then only inside the 24-hour window; not in the pilot).
- No follow-gating ("follow me to get the link") in the pilot: it's a policy grey area on Instagram and an easy reviewer objection.
- Optional "Sent automatically" footer on DMs, on by default (built: Settings → DMs).
- No buying, selling or sharing data; no training models on it; data is used only to run that creator's automations.
- Expect Meta's annual **Data Use Checkup**, and possibly a Data Protection Assessment for messaging. Keep the audit log and retention job so the answers are easy.

---

## 7. Out of the pilot (later)

DM conversations (replying to people who answer the DM; needs the `messages` webhook and 24-hour window handling), Story replies, comment likes (needs Facebook Login + a Page), billing, teams, analytics (DM link clicks via a redirect), more languages.

---

## 8. Phases

Rough effort for one developer. Meta's review time is outside our control, so start phase 0 now.

| # | Phase | Done when | Effort |
|---|---|---|---|
| 0 | **Meta setup (start today, runs in parallel)**: Business Verification, Unified Login configuration, privacy/terms pages, tester accounts | business verified; a tester can complete OAuth on a staging URL | days of work, weeks of waiting |
| 1 | **Port to the VPS, single tenant** (built; shadow run next, see [VPS_RUNBOOK.md](VPS_RUNBOOK.md)): Docker Compose with memory limits, Postgres 18 with roles and autovacuum settings (1.5), pg-boss, adapters (4.1), tests green, proxied DNS + Caddy, pgBackRest to R2 | your account runs on the VPS in `DRY_RUN` and matches the Worker's decisions for 3 days; one restore drill passed; then switch the webhook over | 1–1.5 weeks |
| 2 | **Multi-tenancy + Unified Login** (4.2–4.4; built, not yet tried with real tester accounts. The server's own account still runs from env and KV, and replies still go out one at a time for all accounts together): accounts, encrypted tokens, sessions, row-level security, webhook routing, per-account budgets, deauth + deletion callbacks | 3 tester accounts connect, each gets only its own comments, the cross-account test passes, a deauthorize removes one cleanly | 1.5 weeks |
| 3 | **Reel analysis v2** (5.1–5.2; built, single-tenant: `reels` and `ctas` get `account_id` with the rest of phase 2; CTA eval so far 12/12 on captions, real videos still to label): structured output, CTA detection, states, upload/paste fallback, downloader and Supadata kept but switched off | 30 real Reels analysed; CTA found correctly on ≥ 90% of those that have one | 1 week |
| 4 | **Dashboard** (5.3; built: screens 1–4, 6 and 7. Review, "Try it" and strict keywords came with phase 5) | a new tester goes from login to a working CTA without help | 2 weeks |
| 5 | **DMs on + closed alpha** (code built; DMs are still off on the server, and the alpha hasn't started: see "Closed alpha" in [VPS_RUNBOOK.md](VPS_RUNBOOK.md)): intent CTA question (4.5), review queue, "Try it", 10–20 friendly creators as Instagram testers | a week of real traffic with no wrong DMs in a manual check of 200; no spam blocks | 1 week + 1 week running |
| 6 | **App Review** (code ready; testing, recording and submitting are in [APP_REVIEW.md](APP_REVIEW.md)): screencasts, test account, submission; fix and resubmit if asked | Advanced Access granted for the three permissions | 1–4 weeks waiting |
| 7 | **Pilot in waves**: 50 → 200 → 1,000, a week each, watching queue depth, Gemini spend, Meta error rates, spam blocks | 1,000 accounts connected, p95 comment-to-DM under 2 min outside rate limits | 3–4 weeks |

Rough total: ~8 weeks of building, with App Review overlapping phase 5–6.

---

## 9. Costs (pilot, monthly, estimates)

| Item | Estimate | Notes |
|---|---|---|
| Hostinger KVM 2 | ~$10–15 | check current price |
| Cloudflare (DNS, proxy) | $0 | R2 for backups: cents |
| Sentry | $0 | free tier |
| Gemini: classification | ~100k comments/day × ~300 tokens ≈ **30M tokens/day** | batched 10 per call |
| Gemini: public replies | ~50k replies/day × ~2.5K tokens ≈ **125M tokens/day** | the biggest line. Cut it with context caching of the Reel script, a smaller prompt, and per-account daily caps |
| Gemini: video analysis | ~1,000 Reels/day × ~18K tokens (60 s of video ≈ 290 tokens/s) ≈ **18M tokens/day** | |

At an illustrative $0.10 per million input tokens, ~175M tokens/day is ~$17/day, ~$525/month, mostly public replies. Check current Gemini/Gemma paid prices before the pilot and set per-account caps to match what you're willing to spend per creator.

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| App Review rejected | dashboard shows each permission's use; screencasts follow Meta's checklist; alpha runs on Standard Access meanwhile |
| One viral account floods everything | per-account budgets; backlog as `pending` rows; fair job scheduling |
| Spam blocks on public replies across many accounts | per-account slow-down on code 20/368 (existing logic), conservative default reply rate (0.5), varied text |
| Single VPS goes down or its disk fails | Meta retries webhooks; polling sweep catches the rest; WAL archiving to R2 (minutes of loss); monthly restore drill; upgrade path to a second box |
| Gemini cost overrun | per-account token budgets; replies degrade to "no reply", never to a wrong DM |
| Token leaks | AES-GCM at rest, key outside the DB and its backups, `app_api` can't read `token_enc`, tokens never logged, sessions httpOnly |
| One creator sees another's data | row-level security for the dashboard role, plus a cross-account test on every route |
| A memory spike kills Postgres | container memory limits, streamed uploads, swap, Postgres protected from the OOM killer |
| Wrong DM | DM text is always the creator's; 0.80 threshold; review band; "Try it" before enabling |

---

## 11. Open questions for you

1. Is Business Verification already complete on the Meta Business account that owns this app, or only the documents ready?
2. Pilot pricing: free, or paid from day one? (Changes whether billing is in phase 4.)
3. Pilot audience: Hinglish creators only, or English too? (Affects default voice and the eval set.)
4. ~~OK to drop the yt-dlp downloader and Supadata?~~ Answered 2026-12-18: keep both, switched off for now (`REEL_FALLBACKS_ENABLED`). Only for your own account, when Instagram gives no `media_url`.
