import { ownSettings } from "./accounts";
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
import { dmBudgetLeft, HOUR_MS } from "./ratelimit";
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
        await reels(env, now); // a comment queue that is down must not hide new Reels
      }
      return;
    case CRON_SWEEP:
      return sweep(env, now);
    case CRON_DAILY:
      await refreshTokenIfDue(env, now);
      await renewFbTokenIfDue(env, now);
      return dailySummary(env, now);
    default:
      log("error", "cron.unknown", { cron });
  }
}

/**
 * Every 15 min. Nothing here sends anything; it only puts work back on the queue.
 *   1. pending/sending rows older than 6.5 days → expired
 *   2. rows stuck in `sending` > 10 min → pending (the DM may or may not have
 *      gone out; a resend is safe because Meta rejects a second private reply,
 *      which counts as sent)
 *   3. pending rows with no message in flight → requeue, oldest first, no more
 *      than the DM budget has room for (so held comments don't burn queue ops)
 */
export async function reconcile(env: Env, now: number) {
  const expired = await env.DB.prepare(
    `UPDATE comments SET dm_status = 'expired', updated_at = ?
     WHERE dm_status IN ('pending', 'sending') AND commented_at < ?`,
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

  let requeued = 0;
  const paused = (await env.TOKENS.get(PAUSED_KEY)) ?? (await ownSettings(env)).paused;
  const room = paused ? 0 : Math.min(REQUEUE_MAX, Math.max(0, await dmBudgetLeft(env, now)));
  if (room > 0) {
    const { results } = await env.DB.prepare(
      `SELECT comment_id, media_id, user_id, username, text, commented_at FROM comments
       WHERE dm_status = 'pending' AND updated_at < ?
       ORDER BY commented_at ASC LIMIT ?`,
    )
      .bind(now - IN_FLIGHT_GRACE_MS, room)
      .all<{ comment_id: string; media_id: string; user_id: string; username: string | null; text: string | null; commented_at: number }>();

    const msgs: CommentMessage[] = results.map((r) => ({
      comment_id: r.comment_id,
      media_id: r.media_id,
      user_id: r.user_id,
      username: r.username,
      text: r.text,
      ts: r.commented_at,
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
      requeued += chunk.length;
    }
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

/** Every 15 min, unless paused: stuck analyses, then new Reels (the webhook drops comments on unknown ones). */
async function reels(env: Env, now: number) {
  if (await env.TOKENS.get(PAUSED_KEY)) return;
  try {
    await requeueStaleAnalyses(env, now);
  } catch (err) {
    log("error", "analyze.requeue_failed", { error: String(err) });
  }
  const token = (await getTokenRecord(env))?.access_token;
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
 * Hourly: catch comments whose webhook never arrived. For each enabled Reel,
 * page through its comments until a page holds a comment we already know
 * (assumes newest first; plan §15.5 still to confirm) or 10 pages, and queue
 * the unknown ones from the last 6.5 days.
 */
export async function sweep(env: Env, now: number) {
  if (await env.TOKENS.get(PAUSED_KEY)) {
    log("info", "cron.sweep_skipped", { reason: "paused" });
    return { queued: 0 };
  }
  const token = (await getTokenRecord(env))?.access_token;
  if (!token) {
    log("warn", "cron.sweep_skipped", { reason: "no_access_token" });
    return { queued: 0 };
  }

  // New Reels first, so this same sweep picks up their early comments.
  await discoverSafely(env, token, now);

  let queued = 0;
  for (const mediaId of await enabledReelIds(env.DB, env.IG_USER_ID)) {
    let cursor: string | null = mediaId;
    for (let page = 0; cursor && page < SWEEP_MAX_PAGES; page++) {
      const { result, comments, next } = await listComments(env, token, cursor);
      if (result.outcome === "auth" || result.outcome === "permission") {
        await env.TOKENS.put(PAUSED_KEY, JSON.stringify({ reason: `sweep:${result.outcome}:${result.code}`, at: now }));
        await notify(env, "cron.sweep_paused", `Paused all sending: Instagram returned ${result.outcome} (${result.code}) during the polling sweep.`, { body: result.body });
        return { queued };
      }
      if (result.outcome !== "ok") {
        log("warn", "cron.sweep_page_failed", { media_id: mediaId, outcome: result.outcome, status: result.status, body: result.body });
        break;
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
        if (known.has(c.id) || !userId || userId === env.IG_USER_ID) continue;
        fresh.push({
          comment_id: c.id,
          media_id: mediaId,
          user_id: userId,
          username: c.from?.username ?? c.username ?? null,
          text: c.text ?? null,
          ts,
        });
      }
      for (let i = 0; i < fresh.length; i += SEND_BATCH_MAX) {
        await env.COMMENTS_Q.sendBatch(fresh.slice(i, i + SEND_BATCH_MAX).map((body) => ({ body, contentType: "json" })));
      }
      queued += fresh.length;
      if (known.size > 0 || reachedOld) break;
      cursor = next;
    }
  }
  log("info", "cron.sweep", { queued });
  return { queued };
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
      await env.TOKENS.put(PAUSED_KEY, JSON.stringify({ reason: `token_refresh:${r.outcome}:${r.code}`, at: now }));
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
  const own = await ownSettings(env);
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
    paused: (await env.TOKENS.get(PAUSED_KEY)) ?? (own.paused && !own.connected ? "disconnected_while_paused" : null),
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
