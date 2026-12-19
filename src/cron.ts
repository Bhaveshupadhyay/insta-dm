import { commentsOf, EVERYONE, loadAccount, pauseOnTokenError, pauseOwn, stopped, type Account } from "./accounts";
import { notify } from "./alerts";
import { requeueStaleAnalyses } from "./analyze";
import { EXPIRE_AFTER_MS } from "./consumer";
import { enabledReelIds, knownCommentIds } from "./db";
import {
  getTokenRecord,
  listComments,
  parseIgTime,
  PAUSED_KEY,
  refreshAccessToken,
  saveTokenRecord,
  usesFacebookGraph,
} from "./instagram";
import { discoverForConnectedAccounts, discoverReels } from "./discover";
import { renewFbTokenIfDue, requeueFailedLikes } from "./likes";
import { log } from "./log";
import { encryptStoredTokens } from "./token-crypto";
import { sameName } from "./webhook";
import { dmBudgetLeft, HOUR_MS } from "./ratelimit";
import { eraseOldComments } from "./retention";
import type { CommentMessage, Env } from "./types";

export const CRON_RECONCILE = "*/15 * * * *";
export const CRON_SWEEP = "0 * * * *";
export const CRON_DAILY = "30 3 * * *";

const MIN = 60_000;
const DAY = 24 * HOUR_MS;

/** A row in `sending` this long has crashed mid-flight. */
export const STUCK_AFTER_MS = 10 * MIN;
/**
 * A `pending` row untouched this long has no message in flight: the longest
 * retry delay we set is 15 min (900 s), plus jitter.
 */
export const IN_FLIGHT_GRACE_MS = 16 * MIN;
const REQUEUE_MAX = 500;
const SEND_BATCH_MAX = 100;
const SWEEP_MAX_PAGES = 10;
const REFRESH_WHEN_DAYS_LEFT = 15;

export async function runCron(cron: string, env: Env, now = Date.now()) {
  switch (cron) {
    case CRON_RECONCILE:
      try {
        await reconcile(env, now);
      } finally {
        await encryptStoredTokens(env).catch((err) => log("error", "accounts.encrypt_failed", { error: String(err) }));
        await reels(env, now); // a comment queue that is down must not hide new Reels
      }
      return;
    case CRON_SWEEP:
      return sweep(env, now);
    case CRON_DAILY:
      await forgetOldUsage(env, now).catch((err) => log("error", "cron.usage_cleanup_failed", { error: String(err) }));
      await eraseOldComments(env, now).catch((err) =>
        notify(env, "cron.retention_failed", `Old comments were not erased (${String(err).slice(0, 300)}). The privacy policy promises 90 days; the next daily run tries again.`),
      );
      await refreshTokenIfDue(env, now);
      await renewFbTokenIfDue(env, now);
      return dailySummary(env, now);
    default:
      log("error", "cron.unknown", { cron });
  }
}

/** Daily limits count one UTC day (src/dashboard.ts, spend); days before yesterday's are of no use. */
async function forgetOldUsage(env: Env, now: number) {
  await env.DB.prepare("DELETE FROM daily_usage WHERE day < ?").bind(new Date(now - DAY).toISOString().slice(0, 10)).run();
}

/**
 * Every 15 min. Nothing here sends anything; it only puts work back on the queue.
 *   1. pending, sending and review rows older than 6.5 days → expired
 *   2. rows stuck in `sending` > 10 min → pending (the DM may or may not have
 *      gone out; a resend is safe because Meta rejects a second private reply,
 *      which counts as sent)
 *   3. per account: pending rows with no message in flight → requeue, oldest
 *      first, no more than that account's DM budget has room for (so held
 *      comments don't burn queue ops)
 */
export async function reconcile(env: Env, now: number) {
  const expired = await env.DB.prepare(
    `UPDATE comments SET dm_status = 'expired', updated_at = ?
     WHERE dm_status IN ('pending', 'sending', 'review') AND commented_at < ?`,
  )
    .bind(now, now - EXPIRE_AFTER_MS)
    .run();

  // Back-date updated_at so these are requeued in this same run.
  const unstuck = await env.DB.prepare(
    `UPDATE comments SET dm_status = 'pending', last_error = 'reconciler:stuck_sending', updated_at = ?
     WHERE dm_status = 'sending' AND updated_at < ?`,
  )
    .bind(now - IN_FLIGHT_GRACE_MS - 1, now - STUCK_AFTER_MS)
    .run();

  const likesRequeued = await requeueFailedLikes(env, now).catch((err) => {
    log("error", "cron.likes_requeue_failed", { error: String(err) });
    return 0;
  });

  const own = (await loadAccount(env, null))!;
  const paused = (await stopped(env, own.id)) ?? own.paused;
  let requeued = 0;
  try {
    requeued = await requeuePending(env, own, now);
  } finally {
    // Our own comments' trouble isn't theirs.
    await eachConnected(env, "cron.requeue_failed", await accountsWaiting(env, now), async (acct) => {
      requeued += await requeuePending(env, acct, now);
    });
  }

  log("info", "cron.reconcile", {
    expired: expired.meta.changes,
    unstuck: unstuck.meta.changes,
    requeued,
    likes_requeued: likesRequeued,
    paused: Boolean(paused),
  });
  return { expired: expired.meta.changes, unstuck: unstuck.meta.changes, requeued };
}

/** Connected accounts worked on at once, so a slow one doesn't hold up the rest. */
const ACCOUNTS_AT_ONCE = 5;

/** Run `work` for each connected account. One that fails is logged, and the others go on. */
async function eachConnected(env: Env, event: string, ids: string[], work: (acct: Account) => Promise<void>) {
  const todo = [...ids];
  const next = async () => {
    for (let id = todo.shift(); id; id = todo.shift()) {
      try {
        const acct = await loadAccount(env, id);
        if (acct) await work(acct);
      } catch (err) {
        log("error", event, { account_id: id, error: String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: ACCOUNTS_AT_ONCE }, next));
}

const WAITING = "dm_status = 'pending' AND updated_at < ?";

/** Connected accounts with a pending comment and no message in flight for it. */
async function accountsWaiting(env: Env, now: number): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT ig_user_id FROM reels WHERE ig_user_id <> ? AND media_id IN (SELECT media_id FROM comments WHERE ${WAITING})`,
  )
    .bind(env.IG_USER_ID, now - IN_FLIGHT_GRACE_MS)
    .all<{ ig_user_id: string }>();
  return results.map((r) => r.ig_user_id);
}

/** Requeue an account's pending comments, as many as it can send now. */
async function requeuePending(env: Env, acct: Account, now: number): Promise<number> {
  if (acct.paused || (await stopped(env, acct.id))) return 0;
  const room = Math.min(REQUEUE_MAX, Math.max(0, await dmBudgetLeft(env, now, acct.id)));
  if (!room) return 0;
  const { results } = await env.DB.prepare(
    `SELECT comment_id, media_id, user_id, username, text, commented_at FROM comments
     WHERE ${WAITING} AND ${commentsOf(env, acct.id)}
     ORDER BY commented_at ASC LIMIT ?`,
  )
    .bind(now - IN_FLIGHT_GRACE_MS, acct.id, room)
    .all<{ comment_id: string; media_id: string; user_id: string; username: string | null; text: string | null; commented_at: number }>();

  const msgs: CommentMessage[] = results.map((r) => ({
    comment_id: r.comment_id,
    media_id: r.media_id,
    user_id: r.user_id,
    username: r.username,
    text: r.text,
    ts: r.commented_at,
    ...(acct.own ? {} : { account_id: acct.id }),
  }));
  for (let i = 0; i < msgs.length; i += SEND_BATCH_MAX) {
    const chunk = msgs.slice(i, i + SEND_BATCH_MAX);
    await env.COMMENTS_Q.sendBatch(chunk.map((body) => ({ body, contentType: "json" })));
    // Mark them in flight so the next run leaves them alone.
    await env.DB.batch(
      chunk.map((m) =>
        env.DB.prepare("UPDATE comments SET updated_at = ? WHERE comment_id = ? AND dm_status = 'pending'").bind(now, m.comment_id),
      ),
    );
  }
  return msgs.length;
}

/** Every 15 min, unless paused: stuck analyses, then new Reels (the webhook drops comments on unknown ones). */
async function reels(env: Env, now: number) {
  if (await stopped(env, EVERYONE)) return;
  const ownStopped = await stopped(env, env.IG_USER_ID);
  try {
    await requeueStaleAnalyses(env, now);
  } catch (err) {
    log("error", "analyze.requeue_failed", { error: String(err) });
  }
  const token = ownStopped ? null : (await getTokenRecord(env))?.access_token;
  if (token) await discoverSafely(env, token, now);
  await discoverForConnectedAccounts(env, now);
}

async function discoverSafely(env: Env, token: string, now: number) {
  try {
    await discoverReels(env, token, now);
  } catch (err) {
    log("error", "discover.failed", { error: String(err) });
  }
}

/**
 * Hourly: catch comments whose webhook never arrived, for our own account and
 * then for every connected one that isn't paused, each with its own token.
 */
export async function sweep(env: Env, now: number) {
  let queued = 0;
  try {
    queued = await sweepOwn(env, now);
  } finally {
    if (!(await stopped(env, EVERYONE))) {
      await eachConnected(env, "cron.sweep_failed", await accountsToSweep(env), async (acct) => {
        const token = await acct.token();
        if (token) queued += await sweepReels(env, acct, token, now);
      });
    }
  }
  log("info", "cron.sweep", { queued });
  return { queued };
}

async function accountsToSweep(env: Env): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT ig_user_id FROM accounts WHERE ig_user_id <> ? AND paused_at IS NULL
       AND ig_user_id IN (SELECT ig_user_id FROM reels WHERE enabled = 1) ORDER BY ig_user_id`,
  )
    .bind(env.IG_USER_ID)
    .all<{ ig_user_id: string }>();
  return results.map((r) => r.ig_user_id);
}

async function sweepOwn(env: Env, now: number): Promise<number> {
  const acct = (await loadAccount(env, null))!;
  if (await stopped(env, acct.id)) {
    log("info", "cron.sweep_skipped", { reason: "paused" });
    return 0;
  }
  const token = await acct.token();
  if (!token) {
    log("warn", "cron.sweep_skipped", { reason: "no_access_token" });
    return 0;
  }
  // New Reels first, so this same sweep picks up their early comments.
  await discoverSafely(env, token, now);
  return sweepReels(env, acct, token, now);
}

/**
 * For each enabled Reel of the account, page through its comments until a page
 * holds a comment we already know (assumes newest first; plan §15.5 still to
 * confirm) or 10 pages, and queue the unknown ones from the last 6.5 days.
 */
async function sweepReels(env: Env, acct: Account, token: string, now: number): Promise<number> {
  let queued = 0;
  for (const mediaId of await enabledReelIds(env, acct.id)) {
    const found = await sweepReel(env, acct, token, mediaId, now);
    queued += found.queued;
    if (found.failed === "token") break;
  }
  return queued;
}

export interface SweptReel {
  queued: number;
  /** Comments Instagram gave without their author: nobody to answer. */
  no_author: number;
  /** token: refused, and the account is paused. page: Instagram didn't answer. */
  failed?: "token" | "page";
}

/** One Reel of the hourly sweep; also "Check for new comments" in the dashboard. */
export async function sweepReel(env: Env, acct: Account, token: string, mediaId: string, now: number): Promise<SweptReel> {
  const out: SweptReel = { queued: 0, no_author: 0 };
  let cursor: string | null = mediaId;
  for (let page = 0; cursor && page < SWEEP_MAX_PAGES; page++) {
    const { result, comments, next } = await listComments(acct.api, token, cursor);
    if (result.outcome === "auth" || result.outcome === "permission") {
      await pauseOnTokenError(env, acct, `sweep:${result.outcome}:${result.code}`, now, {
        event: "cron.sweep_paused",
        text: `Paused sending for your own account: Instagram returned ${result.outcome} (${result.code}) during the polling sweep.`,
        fields: { body: result.body },
      });
      return { ...out, failed: "token" };
    }
    if (result.outcome !== "ok") {
      log("warn", "cron.sweep_page_failed", { media_id: mediaId, outcome: result.outcome, status: result.status, body: result.body });
      return { ...out, failed: "page" };
    }

    const known = await knownCommentIds(env.DB, comments.map((c) => c.id));
    const fresh: CommentMessage[] = [];
    let reachedOld = false;
    for (const c of comments) {
      const ts = parseIgTime(c.timestamp) ?? now;
      if (now - ts > EXPIRE_AFTER_MS) {
        reachedOld = true;
        continue;
      }
      const userId = c.from?.id;
      const username = c.from?.username ?? c.username ?? null;
      if (known.has(c.id) || userId === acct.id) continue;
      if (!acct.own && acct.username && sameName(username, acct.username)) continue; // the creator's own comment
      if (!userId) {
        out.no_author++;
        continue;
      }
      fresh.push({
        comment_id: c.id,
        media_id: mediaId,
        user_id: userId,
        username,
        text: c.text ?? null,
        ts,
        ...(acct.own ? {} : { account_id: acct.id }),
      });
    }
    for (let i = 0; i < fresh.length; i += SEND_BATCH_MAX) {
      await env.COMMENTS_Q.sendBatch(fresh.slice(i, i + SEND_BATCH_MAX).map((body) => ({ body, contentType: "json" })));
    }
    out.queued += fresh.length;
    if (known.size > 0 || reachedOld) break;
    cursor = next;
  }
  if (out.no_author) log("warn", "cron.sweep_no_author", { media_id: mediaId, comments: out.no_author });
  return out;
}

/**
 * Daily: refresh the long-lived token when it has under 15 days left (or its
 * expiry is unknown). A token Meta rejects pauses sending.
 */
export async function refreshTokenIfDue(env: Env, now: number) {
  const rec = await getTokenRecord(env);
  if (!rec) {
    await notify(env, "cron.no_token", "No Instagram access token in KV (key ig_token). Nothing can be sent.");
    return { refreshed: false };
  }
  if (rec.expires_at && rec.expires_at - now > REFRESH_WHEN_DAYS_LEFT * DAY) {
    return { refreshed: false };
  }
  // Unified login: a system-user token never expires (store it without
  // expires_at), and a user token can only be renewed with FB_APP_ID set.
  if (usesFacebookGraph(env) && (!rec.expires_at || !env.FB_APP_ID)) {
    if (rec.expires_at) {
      await notify(env, "cron.token_expiring", `The Instagram token expires in ${Math.max(0, Math.floor((rec.expires_at - now) / DAY))} days. Store a new one in KV key ig_token, or set FB_APP_ID so it renews itself.`);
    }
    return { refreshed: false };
  }
  const res = await refreshAccessToken(rec.access_token, env);
  if (!res.ok) {
    const r = res.result;
    if (r.outcome === "auth" || r.outcome === "permission") {
      await pauseOwn(env, `token_refresh:${r.outcome}:${r.code}`, now);
      await notify(env, "cron.token_refresh_paused", `Token refresh rejected (${r.code}: ${r.message}). Sending is paused until you store a new token.`);
    } else {
      await notify(env, "cron.token_refresh_failed", `Token refresh failed (${r.status} ${r.message ?? ""}). Will try again tomorrow.`);
    }
    return { refreshed: false };
  }
  await saveTokenRecord(env, { access_token: res.access_token, expires_at: now + res.expires_in * 1000, refreshed_at: now });
  log("info", "cron.token_refreshed", { expires_in_days: Math.round(res.expires_in / 86400) });
  return { refreshed: true };
}

export interface Summary {
  dm_sent_24h: number;
  dm_dry_run_24h: number;
  replies_24h: number;
  review_open: number;
  failed_24h: number;
  pending: number;
  oldest_pending_hours: number | null;
  dead_letters_open: number;
  token_days_left: number | null;
  paused: string | null;
}

export async function buildSummary(env: Env, now: number): Promise<Summary> {
  const since = now - DAY;
  const one = async (sql: string, ...binds: unknown[]) =>
    (await env.DB.prepare(sql).bind(...binds).first<{ n: number | null }>())?.n ?? 0;
  const [sent, dry, replies, review, failed, pending, oldest, dead] = await Promise.all([
    one("SELECT COUNT(*) AS n FROM comments WHERE dm_status = 'sent' AND dm_sent_at > ?", since),
    one("SELECT COUNT(*) AS n FROM comments WHERE dm_status = 'dry_run' AND dm_sent_at > ?", since),
    one("SELECT COUNT(*) AS n FROM comments WHERE reply_status IN ('sent', 'dry_run') AND updated_at > ?", since),
    one("SELECT COUNT(*) AS n FROM comments WHERE dm_status = 'review'"),
    one("SELECT COUNT(*) AS n FROM comments WHERE dm_status = 'failed' AND updated_at > ?", since),
    one("SELECT COUNT(*) AS n FROM comments WHERE dm_status IN ('pending', 'sending')"),
    one("SELECT MIN(commented_at) AS n FROM comments WHERE dm_status IN ('pending', 'sending')"),
    one("SELECT COUNT(*) AS n FROM dead_letters WHERE replayed_at IS NULL"),
  ]);
  const rec = await getTokenRecord(env);
  const own = (await loadAccount(env, null))!;
  return {
    dm_sent_24h: sent,
    dm_dry_run_24h: dry,
    replies_24h: replies,
    review_open: review,
    failed_24h: failed,
    pending,
    oldest_pending_hours: pending > 0 && oldest ? Math.round(((now - oldest) / HOUR_MS) * 10) / 10 : null,
    dead_letters_open: dead,
    token_days_left: rec?.expires_at ? Math.floor((rec.expires_at - now) / DAY) : null,
    paused: (await env.TOKENS.get(PAUSED_KEY)) ?? (own.paused && !own.storedToken ? "disconnected_while_paused" : null),
  };
}

/** Daily summary; flags anything that needs attention. */
export async function dailySummary(env: Env, now: number) {
  const s = await buildSummary(env, now);
  const warnings: string[] = [];
  if (s.paused) warnings.push(`sending is PAUSED (${s.paused})`);
  if (s.oldest_pending_hours !== null && s.oldest_pending_hours > 12) warnings.push(`oldest pending comment is ${s.oldest_pending_hours} h old`);
  if (s.dead_letters_open > 0) warnings.push(`${s.dead_letters_open} dead letters waiting`);
  if (s.token_days_left !== null && s.token_days_left < 7) warnings.push(`token expires in ${s.token_days_left} days`);
  if (s.review_open > 0) warnings.push(`${s.review_open} comments waiting for review`);

  const text =
    `Daily summary: ${s.dm_sent_24h} DMs sent` +
    (s.dm_dry_run_24h ? ` (+${s.dm_dry_run_24h} dry run)` : "") +
    `, ${s.replies_24h} replies, ${s.failed_24h} failed, ${s.pending} pending.` +
    (warnings.length ? ` Attention: ${warnings.join("; ")}.` : " All clear.");
  await notify(env, "cron.daily_summary", text, { summary: s }, warnings.length ? "error" : "info");
  return s;
}
