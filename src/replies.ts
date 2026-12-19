import { alertFor, loadAccount, pauseOnTokenError, stopped, type Account } from "./accounts";
import { notify } from "./alerts";
import { processLike } from "./likes";
import { lowerReplyRate, recentReplies, setReplyStatus } from "./db";
import { generateReply, parseModelList, type ReplyContext, type ReplyKind, type ThreadPrompt } from "./generate";
import { postCommentReply, type IgResult } from "./instagram";
import { log } from "./log";
import { backoffDelay, noteUsage } from "./ratelimit";
import { botRepliesInThread, fetchThread, threadContext, threadReplyLimit } from "./thread";
import { isDryRun, type Env, type ReplyMessage } from "./types";

const SLOW_DOWN_DELAY_S = 600;
const PAUSED_RETRY_DELAY_S = 900;
/**
 * While every model is down or overloaded, a reply waits and tries again on
 * delivery attempts 1–7 (about 3 hours in all), then is skipped: there is no
 * stock reply to fall back on. Must stay under the queue's max_retries (10),
 * or the message ends in the DLQ instead.
 */
export const MODEL_RETRY_ATTEMPTS = 7;

/** 2, 4, 8, 16, 32 min, then hourly (plus up to a minute of jitter). */
export function modelRetryDelay(attempts: number, rand: () => number = Math.random): number {
  return Math.min(3600, 120 * 2 ** Math.max(0, attempts - 1)) + Math.floor(rand() * 60);
}

interface ReplyRow {
  comment_id: string;
  media_id: string;
  /** The Reel's owner; null = the server's own account. */
  ig_user_id: string | null;
  parent_id: string | null;
  username: string | null;
  commented_at: number;
  max_thread_replies: number | null;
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
    `SELECT c.comment_id, c.media_id, c.parent_id, c.username, c.commented_at, c.text, c.label, c.dm_status, c.reply_status,
            r.title, r.faq, r.script, r.max_thread_replies, r.ig_user_id
     FROM comments c JOIN reels r ON r.media_id = c.media_id
     WHERE c.comment_id = ?`,
  )
    .bind(comment_id)
    .first<ReplyRow>();
  if (!row || row.reply_status !== "queued") {
    // `posting` too: an earlier try may have posted it, so never post again.
    log("info", "replies.not_queued", { comment_id, reply_status: row?.reply_status ?? null });
    return msg.ack();
  }
  // From here on it is the Reel owner's reply: their token, name, voice and pause.
  const acct = await loadAccount(env, row.ig_user_id);
  if (!acct) {
    log("info", "replies.account_gone", { comment_id });
    return msg.ack();
  }
  const kind = replyKind(row.dm_status, row.label, row.text, acct.username);
  if (!kind) {
    await setReplyStatus(env.DB, comment_id, "skipped", now);
    return msg.ack();
  }

  // The bot replies at most N times under one top-level comment.
  const rootId = row.parent_id ?? row.comment_id;
  const limit = threadReplyLimit(env, row.max_thread_replies);
  const posted = await botRepliesInThread(env.DB, rootId);
  if (posted >= limit) {
    await setReplyStatus(env.DB, comment_id, "skipped", now);
    log("info", "replies.thread_limit", { comment_id, root_comment_id: rootId, posted, limit });
    return msg.ack();
  }

  // Paused in the dashboard, or by a token error: skipped, not held. Nobody wants days of replies at once on resume.
  if (acct.paused) {
    await setReplyStatus(env.DB, comment_id, "skipped", now);
    log("info", "replies.paused_by_creator", { comment_id });
    return msg.ack();
  }

  if (await stopped(env, acct.id)) {
    log("warn", "replies.paused", { comment_id });
    return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
  }

  const models = [env.GEMMA_MODEL, ...parseModelList(env.REPLY_BACKUP_MODELS)];

  // 2. A reply in a thread: read the conversation so far. Without it there is no reply.
  const ctx = row.parent_id ? await loadThread(msg, env, acct, row, rootId, models, now) : { thread: null, token: null };
  if (!ctx) return; // acked or retried
  const { thread } = ctx;

  // 3. Write it: Gemma → validator. No valid reply, no post.
  const ownInThread = thread ? [thread.root, ...thread.messages].filter((m) => m.own).map((m) => m.text) : [];
  const recent = [...(await recentReplies(env, acct.id, 20)), ...ownInThread];
  const reply = await generateReply(
    env.GEMINI_API_KEY,
    env.GEMMA_MODEL,
    replyContext(acct, kind, row, thread),
    recent,
    fetch,
    models.slice(1),
  );
  log("info", "replies.generated", {
    comment_id,
    kind,
    source: reply.source,
    reason: reply.source === "none" ? reply.reason : undefined,
    text: reply.text,
    attempts: msg.attempts,
    thread: thread ? { root_comment_id: rootId, messages: thread.messages.length, summarized: thread.summarizedCount } : undefined,
  });
  if (reply.source === "none") return noReply(msg, env, comment_id, reply, now);

  if (isDryRun(env)) {
    await setReplyStatus(env.DB, comment_id, "dry_run", now, reply.text);
    return msg.ack();
  }
  return postReply(msg, env, acct, row, reply.text, ctx.token, now);
}

/** What the model is told: the comment, its Reel, and the account's voice. */
export const replyContext = (
  acct: Account,
  kind: ReplyKind,
  row: Pick<ReplyRow, "text" | "username" | "title" | "faq" | "script">,
  thread: ThreadPrompt | null,
): ReplyContext => ({
  kind,
  comment: row.text ?? "",
  reelTitle: row.title,
  faq: row.faq,
  script: row.script,
  thread,
  author: row.username ? `@${row.username}` : null,
  voice: acct.voice,
  rules: acct.own ? undefined : [], // REPLY_RULES are about our own Reels
});

/**
 * The thread a reply belongs to, as the prompt gets it, plus the token used
 * to read it. Null when the message was already acked or retried.
 */
async function loadThread(
  msg: Message<ReplyMessage>,
  env: Env,
  acct: Account,
  row: ReplyRow,
  rootId: string,
  models: string[],
  now: number,
): Promise<{ thread: ThreadPrompt; token: string } | null> {
  const token = await acct.token();
  if (!token) {
    log("error", "replies.no_access_token", { comment_id: row.comment_id, alert: true });
    msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
    return null;
  }
  const t = await fetchThread(acct.api, token, rootId, row);
  if (!t.ok) {
    await noteUsage(env, acct.id, t.result.usagePct);
    await threadReadFailed(msg, env, acct, row, t.result, now);
    return null;
  }
  const thread = await threadContext(
    env,
    { rootId, mediaId: row.media_id, reelTitle: row.title, root: t.root, messages: t.messages, now },
    fetch,
    models,
  );
  return { thread, token };
}

/**
 * No model wrote a valid reply. While every model is down or overloaded,
 * wait and try again rather than post something that wasn't written for
 * this comment; after that, or for any other failure, skip it.
 */
async function noReply(msg: Message<ReplyMessage>, env: Env, commentId: string, reply: { reason: string; transient: boolean }, now: number) {
  if (reply.transient && msg.attempts <= MODEL_RETRY_ATTEMPTS) {
    const delaySeconds = modelRetryDelay(msg.attempts);
    log("warn", "replies.model_unavailable_retry", { comment_id: commentId, attempts: msg.attempts, delay_s: delaySeconds, reason: reply.reason });
    return msg.retry({ delaySeconds });
  }
  await setReplyStatus(env.DB, commentId, "skipped", now);
  log("warn", "replies.skipped_no_reply", { comment_id: commentId, reason: reply.reason, attempts: msg.attempts });
  if (reply.reason !== "no_api_key") {
    await notify(
      env,
      reply.transient ? "replies.model_unavailable" : "replies.model_failed",
      reply.transient
        ? `Gemini models stayed unavailable for a public reply after ${msg.attempts} tries over a few hours; it was skipped, nothing was posted.`
        : "No model wrote a valid public reply; it was skipped, nothing was posted.",
      { comment_id: commentId, reason: reply.reason },
      { cooldownS: 60 * 60 },
    );
  }
  return msg.ack();
}

/**
 * Post the reply. The row moves to `posting` first, so if Instagram takes
 * the reply but saving `sent` fails, a retry finds `posting` and doesn't
 * post twice; `posting` also counts toward the thread limit. Outcomes where
 * Instagram surely didn't post put it back to `queued` before retrying.
 */
async function postReply(msg: Message<ReplyMessage>, env: Env, acct: Account, row: ReplyRow, text: string, token: string | null, now: number) {
  const { comment_id } = row;
  token ??= await acct.token();
  if (!token) {
    log("error", "replies.no_access_token", { comment_id, alert: true });
    return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
  }
  const claimed = await env.DB.prepare(
    "UPDATE comments SET reply_status = 'posting', reply_text = ?, updated_at = ? WHERE comment_id = ? AND reply_status = 'queued'",
  )
    .bind(text, now, comment_id)
    .run();
  if (claimed.meta.changes !== 1) {
    log("info", "replies.not_queued", { comment_id });
    return msg.ack();
  }

  const res = await postCommentReply(acct.api, token, comment_id, text);
  await noteUsage(env, acct.id, res.usagePct);
  const alert = alertFor(acct, "replies.rate_limited");
  const fields = { comment_id, account_id: acct.id, outcome: res.outcome, status: res.status, code: res.code, body: res.body };
  const retryLater = async (delaySeconds: number) => {
    await setReplyStatus(env.DB, comment_id, "queued", now);
    return msg.retry({ delaySeconds });
  };

  switch (res.outcome) {
    case "ok":
    case "already_sent":
      await setReplyStatus(env.DB, comment_id, "sent", now, text);
      log("info", "replies.sent", { comment_id });
      return msg.ack();
    case "spam_blocked": {
      const rate = await lowerReplyRate(env.DB, row.media_id);
      await notify(env, "replies.spam_blocked", `${alert.prefix}Instagram flagged a public reply as spam. Reply rate for Reel ${row.media_id} lowered to ${rate}.`, { ...fields, new_public_reply_rate: rate });
      return retryLater(SLOW_DOWN_DELAY_S);
    }
    case "rate_limited":
      log("warn", "replies.rate_limited", fields);
      await notify(env, "replies.rate_limited", `${alert.prefix}Instagram is rate limiting public replies (code ${res.code ?? res.status}). Retrying in ${Math.round(SLOW_DOWN_DELAY_S / 60)} min.`, fields, { cooldownS: 30 * 60, throttleKey: alert.throttleKey });
      return retryLater(SLOW_DOWN_DELAY_S);
    case "transient":
      log("warn", "replies.transient", { ...fields, message: res.message });
      return retryLater(backoffDelay(msg.attempts));
    case "auth":
    case "permission":
      await pauseOnTokenError(env, acct, `replies:${res.outcome}:${res.code}`, now, {
        event: "replies.setup_error",
        text: `Paused sending for your own account: public reply got ${res.outcome} (${res.code}).`,
        fields,
      });
      return retryLater(PAUSED_RETRY_DELAY_S);
    case "permanent":
      await setReplyStatus(env.DB, comment_id, "failed", now);
      log("warn", "replies.failed", fields);
      return msg.ack();
  }
}

/**
 * Reading a thread failed. A deleted comment or another lasting error: skip,
 * since a reply without the conversation could answer the wrong thing. A
 * setup error pauses sending, as for posting. Otherwise try again later.
 */
async function threadReadFailed(msg: Message<ReplyMessage>, env: Env, acct: Account, row: ReplyRow, res: IgResult, now: number) {
  const fields = { comment_id: row.comment_id, root_comment_id: row.parent_id, outcome: res.outcome, status: res.status, code: res.code, body: res.body };
  switch (res.outcome) {
    case "auth":
    case "permission":
      await pauseOnTokenError(env, acct, `replies:thread:${res.outcome}:${res.code}`, now, {
        event: "replies.setup_error",
        text: `Paused sending for your own account: reading a reply thread got ${res.outcome} (${res.code}).`,
        fields,
      });
      return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
    case "permanent": // deleted, or too long to read whole
      await setReplyStatus(env.DB, row.comment_id, "skipped", now);
      log("warn", "replies.thread_unreadable", fields);
      return msg.ack();
    case "rate_limited":
    case "spam_blocked":
      log("warn", "replies.thread_rate_limited", fields);
      return msg.retry({ delaySeconds: SLOW_DOWN_DELAY_S });
    default:
      log("warn", "replies.thread_transient", { ...fields, message: res.message });
      return msg.retry({ delaySeconds: backoffDelay(msg.attempts) });
  }
}
