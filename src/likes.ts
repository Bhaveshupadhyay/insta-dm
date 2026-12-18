/**
 * Liking comments from your account.
 *
 * The Decisions API judges each comment in the same call that decides its
 * intent (src/decisions.ts, LIKE_CRITERIA): praise, emotion, agreement,
 * personal stories and questions are liked; spam, insults, "fake story"
 * comments and anything unclear are not. A like is a public endorsement, so
 * only a probability of LIKE_THRESHOLD or more counts.
 *
 * The like goes out through the public-replies queue ({ action: "like" }),
 * 5–60 s after the comment, one at a time: Meta locks an account for an hour
 * after more than 50 like requests in 5 seconds.
 *
 * Meta has comment likes only in the Instagram API with Facebook Login, so
 * this uses its own token, in KV key `fb_token`:
 *   { "access_token": "<Facebook Login user token>", "ig_user_id": "<id>", "expires_at": <ms> }
 * with instagram_basic and instagram_manage_engagement. Without it, comments
 * are still judged (like_score) but marked skipped. A token Meta rejects
 * stops likes only (`likes_paused`), never DMs or replies.
 *
 * That token is the server's own account's, so only comments on its Reels are liked.
 */
import { notify } from "./alerts";
import { LIKE_THRESHOLD } from "./decisions";
import { isOwnReel, loadAccount } from "./accounts";
import { likeComment, PAUSED_KEY } from "./instagram";
import { log } from "./log";
import { backoffDelay } from "./ratelimit";
import { isTagOnly } from "./replies";
import { isDryRun, likesEnabled, type Env, type ReplyMessage } from "./types";

export const FB_TOKEN_KEY = "fb_token";
export const LIKES_PAUSED_KEY = "likes_paused";
const RATE_LIMIT_DELAY_S = 600;
const PAUSED_RETRY_DELAY_S = 900;

export interface FbTokenRecord {
  access_token: string;
  /** The Instagram account's id as Facebook Login sees it; defaults to IG_USER_ID. */
  ig_user_id?: string;
  /** ms since epoch */
  expires_at?: number;
}

export async function getFbToken(env: Env): Promise<FbTokenRecord | null> {
  const raw = await env.TOKENS.get(FB_TOKEN_KEY);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as FbTokenRecord;
    return rec.access_token ? rec : null;
  } catch {
    return null;
  }
}

/** 5–60 s, so likes don't land the instant a comment is posted. */
export function likeDelaySeconds(rand: () => number = Math.random): number {
  return 5 + Math.floor(rand() * 56);
}

/** Whether a comment with this score and text gets a like. */
export function shouldLike(score: number | null | undefined, text: string | null, label?: string): boolean {
  // The like and intent answers are independent: never like what was labelled spam.
  return typeof score === "number" && score >= LIKE_THRESHOLD && label !== "spam" && !isTagOnly(text);
}

/**
 * Called by the comments consumer once the Decisions API has judged a
 * comment. Queues the like at most once per comment (like_status IS NULL).
 * `score` undefined means the comment wasn't judged this time: do nothing.
 * Never throws.
 */
export async function maybeQueueLike(
  env: Env,
  commentId: string,
  score: number | null | undefined,
  text: string | null,
  label?: string,
): Promise<void> {
  if (score === undefined) return;
  let claimed = false;
  try {
    const like = likesEnabled(env) && shouldLike(score, text, label);
    const set = await env.DB.prepare("UPDATE comments SET like_status = ? WHERE comment_id = ? AND like_status IS NULL")
      .bind(like ? "queued" : "skipped", commentId)
      .run();
    claimed = like && set.meta.changes > 0;
    if (claimed) await sendLike(env, commentId);
  } catch (err) {
    log("error", "likes.queue_failed", { comment_id: commentId, error: String(err) });
    // Leave it for requeueFailedLikes (every 15 min), not stuck as `queued` with no message.
    if (claimed) await setLikeStatus(env, commentId, "queue_failed").catch(() => undefined);
  }
}

function sendLike(env: Env, commentId: string) {
  return env.REPLIES_Q.send({ comment_id: commentId, action: "like" }, { delaySeconds: likeDelaySeconds(), contentType: "json" });
}

const REQUEUE_LIKES_MAX = 50;
const REQUEUE_LIKES_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Reconciler: queue again the likes whose first send failed (last 24 h only). */
export async function requeueFailedLikes(env: Env, now: number): Promise<number> {
  if (!likesEnabled(env)) return 0;
  const { results } = await env.DB.prepare(
    "SELECT comment_id FROM comments WHERE like_status = 'queue_failed' AND commented_at > ? ORDER BY commented_at LIMIT ?",
  )
    .bind(now - REQUEUE_LIKES_WINDOW_MS, REQUEUE_LIKES_MAX)
    .all<{ comment_id: string }>();
  let n = 0;
  for (const { comment_id } of results) {
    try {
      await sendLike(env, comment_id);
      await setLikeStatus(env, comment_id, "queued");
      n++;
    } catch (err) {
      log("error", "likes.requeue_failed", { comment_id, error: String(err) });
      break; // the queue is still refusing; try again next run
    }
  }
  return n;
}

async function setLikeStatus(env: Env, commentId: string, status: string) {
  await env.DB.prepare("UPDATE comments SET like_status = ? WHERE comment_id = ?").bind(status, commentId).run();
}

/** public-replies consumer, { action: "like" } messages. */
export async function processLike(msg: Message<ReplyMessage>, env: Env) {
  const { comment_id } = msg.body;
  const row = await env.DB.prepare("SELECT c.like_status, r.ig_user_id FROM comments c LEFT JOIN reels r ON r.media_id = c.media_id WHERE c.comment_id = ?")
    .bind(comment_id)
    .first<{ like_status: string | null; ig_user_id: string | null }>();
  if (row?.like_status !== "queued") return msg.ack();

  if (!likesEnabled(env) || !isOwnReel(env, row)) {
    await setLikeStatus(env, comment_id, "skipped");
    return msg.ack();
  }
  if ((await loadAccount(env, null))!.paused) {
    await setLikeStatus(env, comment_id, "skipped");
    return msg.ack();
  }
  if ((await env.TOKENS.get(PAUSED_KEY)) || (await env.TOKENS.get(LIKES_PAUSED_KEY))) {
    return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
  }
  if (isDryRun(env)) {
    await setLikeStatus(env, comment_id, "dry_run");
    return msg.ack();
  }
  const fb = await getFbToken(env);
  if (!fb) {
    await setLikeStatus(env, comment_id, "skipped");
    log("warn", "likes.no_fb_token", { comment_id });
    return msg.ack();
  }

  const res = await likeComment(env, fb.access_token, fb.ig_user_id ?? env.IG_USER_ID, comment_id);
  const fields = { comment_id, outcome: res.outcome, status: res.status, code: res.code, body: res.body };
  switch (res.outcome) {
    case "ok":
    case "already_sent":
      await setLikeStatus(env, comment_id, "liked");
      log("info", "likes.liked", { comment_id });
      return msg.ack();
    case "rate_limited":
    case "spam_blocked":
      log("warn", `likes.${res.outcome}`, fields);
      return msg.retry({ delaySeconds: RATE_LIMIT_DELAY_S });
    case "transient":
      log("warn", "likes.transient", { ...fields, message: res.message });
      return msg.retry({ delaySeconds: backoffDelay(msg.attempts) });
    case "auth":
    case "permission":
      // Stops likes only: DMs and replies use the Instagram Login token.
      await env.TOKENS.put(LIKES_PAUSED_KEY, JSON.stringify({ reason: `${res.outcome}:${res.code}`, at: Date.now() }));
      await notify(env, "likes.setup_error", `Stopped liking comments: Meta answered ${res.outcome} (${res.code}: ${res.message ?? ""}). Store a new fb_token, then delete the likes_paused KV key.`, fields);
      return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
    case "permanent":
      // Deleted comment, a private account's comment, or similar.
      await setLikeStatus(env, comment_id, "failed");
      log("warn", "likes.failed", fields);
      return msg.ack();
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RENEW_WHEN_DAYS_LEFT = 15;

/**
 * Daily: a Facebook Login user token lasts 60 days. With FB_APP_ID and
 * FB_APP_SECRET set, renew it when under 15 days are left
 * (GET /oauth/access_token?grant_type=fb_exchange_token); otherwise alert.
 */
export async function renewFbTokenIfDue(env: Env, now: number, fetchImpl: typeof fetch = fetch) {
  const rec = await getFbToken(env);
  if (!rec?.expires_at || rec.expires_at - now > RENEW_WHEN_DAYS_LEFT * DAY_MS) return { renewed: false };
  const daysLeft = Math.max(0, Math.floor((rec.expires_at - now) / DAY_MS));
  if (!env.FB_APP_ID || !env.FB_APP_SECRET) {
    await notify(env, "likes.fb_token_expiring", `The Facebook token used for liking comments expires in ${daysLeft} days. Store a new one in KV key fb_token, or set FB_APP_ID and FB_APP_SECRET so it renews itself.`);
    return { renewed: false };
  }
  const url =
    `https://graph.facebook.com/${env.FB_API_VERSION ?? "v27.0"}/oauth/access_token?grant_type=fb_exchange_token` +
    `&client_id=${encodeURIComponent(env.FB_APP_ID)}&client_secret=${encodeURIComponent(env.FB_APP_SECRET)}` +
    `&fb_exchange_token=${encodeURIComponent(rec.access_token)}`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json()) as { access_token?: string; expires_in?: number; error?: { message?: string } };
    if (!res.ok || !body.access_token) throw new Error(`${res.status} ${body.error?.message ?? ""}`);
    const next: FbTokenRecord = { ...rec, access_token: body.access_token, expires_at: now + (body.expires_in ?? 60 * 24 * 3600) * 1000 };
    await env.TOKENS.put(FB_TOKEN_KEY, JSON.stringify(next));
    log("info", "likes.fb_token_renewed", { expires_at: next.expires_at });
    return { renewed: true };
  } catch (err) {
    await notify(env, "likes.fb_token_renew_failed", `Renewing the Facebook token for likes failed (${String(err)}); it expires in ${daysLeft} days.`);
    return { renewed: false };
  }
}
