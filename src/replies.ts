import { notify } from "./alerts";
import { processLike } from "./likes";
import { lowerReplyRate, recentReplies, setReplyStatus } from "./db";
import { generateReply, parseModelList, validateReply, type ReplyKind } from "./generate";
import { getAccessToken, PAUSED_KEY, postCommentReply } from "./instagram";
import { log } from "./log";
import { backoffDelay, noteUsage } from "./ratelimit";
import { isDryRun, type Env, type ReplyMessage } from "./types";

const SLOW_DOWN_DELAY_S = 600;
const PAUSED_RETRY_DELAY_S = 900;
/**
 * While every model is overloaded, a reply waits and tries again this many
 * times (delivery attempts 1 and 2 retry) before it settles for a stock
 * template, or no reply when none fits. Must stay under the queue's
 * max_retries (3), or the message ends in the DLQ instead.
 */
const MODEL_RETRY_ATTEMPTS = 2;

/** 2–3 min, then 4–5 min: Gemini's "high demand" spikes usually pass in minutes. */
export function modelRetryDelay(attempts: number, rand: () => number = Math.random): number {
  return 120 * attempts + Math.floor(rand() * 60);
}

interface ReplyRow {
  comment_id: string;
  media_id: string;
  text: string | null;
  label: string | null;
  dm_status: string;
  reply_status: string;
  title: string | null;
  faq: string | null;
  script: string | null;
}

/**
 * Only @mentions or #names (plus emoji or punctuation): someone tagging a
 * friend, e.g. "@rafsan_islam07" or "#aryan".
 */
export function isTagOnly(text: string | null | undefined): boolean {
  if (!text || !/[@#][\w.]+/u.test(text)) return false;
  return !/[\p{L}\p{N}]/u.test(text.replace(/[@#][\p{L}\p{N}_.]+/gu, ""));
}

/** A comment with no text at all: a GIF or sticker. Nothing to reply to. */
export const hasNoText = (text: string | null | undefined): boolean => text === null || (typeof text === "string" && !text.trim());

const MENTION_RE = /@([\p{L}\p{N}_.]+)/gu;

/** The comment without @mentions of our own account ("@justmoodbites 😢" → " 😢"). */
export function withoutOwnMentions(text: string, ownUsername?: string): string {
  const own = ownUsername?.trim().replace(/^@/, "").toLowerCase();
  if (!own) return text;
  return text.replace(MENTION_RE, (m, name: string) => (name.replace(/\.+$/, "").toLowerCase() === own ? "" : m));
}

/**
 * Tags another account: "@simra phir kb? 😂", "mera bhai jaisa dost @sajjad love you".
 * The comment is talking to that friend, not to us, so a reply from us would be
 * answering someone else's conversation.
 */
export function mentionsOthers(text: string | null | undefined, ownUsername?: string): boolean {
  if (!text) return false;
  return /@[\p{L}\p{N}_.]+/u.test(withoutOwnMentions(text, ownUsername));
}

/**
 * Which kind of reply a comment gets; null = none. Comments that tag someone
 * else, tag-only comments and ones with no text get none. `ownUsername` is our
 * account: tagging it ("@justmoodbites 😢") is talking to us and still gets a reply.
 */
export function replyKind(dmStatus: string, label: string | null, text?: string | null, ownUsername?: string): ReplyKind | null {
  if (typeof text === "string") text = withoutOwnMentions(text, ownUsername);
  if (hasNoText(text) || isTagOnly(text) || mentionsOthers(text)) return null;
  if (dmStatus === "sent" || dmStatus === "dry_run") return "dm_sent";
  if (dmStatus !== "skipped") return null; // review, duplicate_user, failed, expired, pending…
  if (label === "question") return "question";
  if (label === "other") return "other";
  // a request on a Reel with no DM offer, or while DMs are off
  if (label === "wants_link" || label === "review") return "other";
  return null; // spam, reel disabled
}

/** Random delay so replies don't go out as a burst (plan §5.3 step 8). */
export function replyDelaySeconds(rand: () => number = Math.random): number {
  return 15 + Math.floor(rand() * 76); // 15–90 s
}

/**
 * Called by the comments consumer once a comment's DM decision is final.
 * Queues a delayed public reply with probability public_reply_rate.
 * Never throws: a reply must never hold up or undo a DM. Returns false only
 * when the queue refused the reply, so a caller whose reply is the comment's
 * only response can retry the comment.
 */
export async function maybeQueueReply(
  env: Env,
  commentId: string,
  kind: ReplyKind | null,
  publicReplyRate: number,
  now: number,
): Promise<boolean> {
  try {
    if (!kind || Math.random() >= publicReplyRate) {
      await setReplyStatus(env.DB, commentId, "skipped", now);
      return true;
    }
    await env.REPLIES_Q.send({ comment_id: commentId }, { delaySeconds: replyDelaySeconds(), contentType: "json" });
  } catch (err) {
    log("error", "replies.queue_failed", { comment_id: commentId, error: String(err) });
    return false;
  }
  try {
    await setReplyStatus(env.DB, commentId, "queued", now);
  } catch (err) {
    // The reply is on its way; only the status is stale.
    log("error", "replies.status_failed", { comment_id: commentId, error: String(err) });
  }
  return true;
}

/** public-replies consumer (batch size 1, concurrency 1). */
export async function handleReplies(batch: MessageBatch<ReplyMessage>, env: Env) {
  for (const msg of batch.messages) {
    try {
      if (msg.body.action === "like") await processLike(msg, env);
      else await processReply(msg, env);
    } catch (err) {
      log("error", "replies.process_failed", { comment_id: msg.body.comment_id, error: String(err) });
      msg.retry({ delaySeconds: backoffDelay(msg.attempts) });
    }
  }
}

async function processReply(msg: Message<ReplyMessage>, env: Env) {
  const { comment_id } = msg.body;
  const now = Date.now();

  // 1. Re-read the row; only `queued` replies go out.
  const row = await env.DB.prepare(
    `SELECT c.comment_id, c.media_id, c.text, c.label, c.dm_status, c.reply_status, r.title, r.faq, r.script
     FROM comments c JOIN reels r ON r.media_id = c.media_id
     WHERE c.comment_id = ?`,
  )
    .bind(comment_id)
    .first<ReplyRow>();
  if (!row || row.reply_status !== "queued") {
    log("info", "replies.not_queued", { comment_id, reply_status: row?.reply_status ?? null });
    return msg.ack();
  }
  const kind = replyKind(row.dm_status, row.label, row.text, env.IG_USERNAME);
  if (!kind) {
    await setReplyStatus(env.DB, comment_id, "skipped", now);
    return msg.ack();
  }

  if (await env.TOKENS.get(PAUSED_KEY)) {
    log("warn", "replies.paused", { comment_id });
    return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
  }

  // 2. Write it: Gemma → validator → fallback template
  const recent = await recentReplies(env.DB, 20);
  const reply = await generateReply(
    env.GEMINI_API_KEY,
    env.GEMMA_MODEL,
    { kind, comment: row.text ?? "", reelTitle: row.title, faq: row.faq, script: row.script },
    recent,
    fetch,
    parseModelList(env.REPLY_BACKUP_MODELS),
  );
  log("info", "replies.generated", { comment_id, kind, source: reply.source, reason: reply.reason, text: reply.text, attempts: msg.attempts });

  // Every model was overloaded or timed out: try again in a few minutes
  // rather than settle for a template, or for no reply when none fits.
  if (reply.transient && msg.attempts <= MODEL_RETRY_ATTEMPTS) {
    const delaySeconds = modelRetryDelay(msg.attempts);
    log("warn", "replies.model_unavailable_retry", { comment_id, attempts: msg.attempts, delay_s: delaySeconds, reason: reply.reason });
    return msg.retry({ delaySeconds });
  }
  // Last guard: never post text that fails the validator (e.g. every
  // template for this kind was used in the last 20 replies).
  const check = reply.text ? validateReply(reply.text, recent, kind) : null;

  if (reply.transient) {
    const outcome = !check
      ? "no stock reply fits, so it was skipped"
      : check.ok
        ? "posting a stock reply"
        : `the stock reply was rejected (${check.reason}), so it was skipped`;
    await notify(
      env,
      "replies.model_unavailable",
      `Gemini models stayed unavailable for a public reply after ${msg.attempts} tries; ${outcome}.`,
      { comment_id, reason: reply.reason },
      { cooldownS: 60 * 60 },
    );
  }

  // Gemma couldn't reply and no stock reply fits this comment's mood.
  if (!reply.text || !check) {
    await setReplyStatus(env.DB, comment_id, "skipped", now);
    log("warn", "replies.skipped_no_fitting_fallback", { comment_id, reason: reply.reason });
    return msg.ack();
  }

  if (!check.ok) {
    await setReplyStatus(env.DB, comment_id, "skipped", now);
    log("warn", "replies.skipped_invalid", { comment_id, reason: check.reason });
    return msg.ack();
  }

  if (isDryRun(env)) {
    await setReplyStatus(env.DB, comment_id, "dry_run", now, reply.text);
    return msg.ack();
  }

  // 3. Post it
  const token = await getAccessToken(env);
  if (!token) {
    log("error", "replies.no_access_token", { comment_id, alert: true });
    return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
  }
  const res = await postCommentReply(env, token, comment_id, reply.text);
  await noteUsage(env, res.usagePct);
  const fields = { comment_id, outcome: res.outcome, status: res.status, code: res.code, body: res.body };

  switch (res.outcome) {
    case "ok":
    case "already_sent":
      await setReplyStatus(env.DB, comment_id, "sent", now, reply.text);
      log("info", "replies.sent", { comment_id });
      return msg.ack();
    case "spam_blocked": {
      const rate = await lowerReplyRate(env.DB, row.media_id);
      await notify(env, "replies.spam_blocked", `Instagram flagged a public reply as spam. Reply rate for Reel ${row.media_id} lowered to ${rate}.`, { ...fields, new_public_reply_rate: rate });
      return msg.retry({ delaySeconds: SLOW_DOWN_DELAY_S });
    }
    case "rate_limited":
      log("warn", "replies.rate_limited", fields);
      await notify(env, "replies.rate_limited", `Instagram is rate limiting public replies (code ${res.code ?? res.status}). Retrying in ${Math.round(SLOW_DOWN_DELAY_S / 60)} min.`, fields, { cooldownS: 30 * 60 });
      return msg.retry({ delaySeconds: SLOW_DOWN_DELAY_S });
    case "transient":
      log("warn", "replies.transient", { ...fields, message: res.message });
      return msg.retry({ delaySeconds: backoffDelay(msg.attempts) });
    case "auth":
    case "permission":
      await env.TOKENS.put(PAUSED_KEY, JSON.stringify({ reason: `replies:${res.outcome}:${res.code}`, at: now }));
      await notify(env, "replies.setup_error", `Paused all sending: public reply got ${res.outcome} (${res.code}).`, fields);
      return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
    case "permanent":
      await setReplyStatus(env.DB, comment_id, "failed", now);
      log("warn", "replies.failed", fields);
      return msg.ack();
  }
}
