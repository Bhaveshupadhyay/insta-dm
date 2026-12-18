import { isOwnReel, ownSettings } from "./accounts";
import { notify } from "./alerts";
import { initialClassification, parseKeywords, type Classification } from "./classify";
import {
  addRecipient,
  claimComment,
  getReel,
  markSent,
  removeRecipient,
  setDmStatus,
  setLabel,
} from "./db";
import { decide } from "./decisions";
import { ensureReel } from "./discover";
import { getAccessToken, PAUSED_KEY, sendPrivateReply, type IgResult } from "./instagram";
import { log } from "./log";
import { maybeQueueLike } from "./likes";
import { maybeQueueReply, replyKind } from "./replies";
import { backoffDelay, budgetRetryDelay, dmBudgetLeft, noteUsage, rateLimitDelay } from "./ratelimit";
import { dmsEnabled, isDryRun, likesEnabled, type CommentMessage, type Env, type ReelRow } from "./types";

/** Private replies are allowed for 7 days; stop at 6.5 for a safety margin. */
export const EXPIRE_AFTER_MS = 6.5 * 24 * 60 * 60 * 1000;

const CLAIM_RETRY_DELAY_S = 30;
const PAUSED_RETRY_DELAY_S = 900;
const LOOKUP_RETRY_DELAY_S = 60;
/** Then the comment is dropped, not dead-lettered: discovery and the sweep find both later. */
const LOOKUP_MAX_ATTEMPTS = 4;
/** Repeated alerts of one kind (rate limits, API failures) reach Slack/Telegram at most once per this. */
const ALERT_COOLDOWN_S = 30 * 60;

/**
 * A comment whose Decisions call failed for a temporary reason (429, 5xx,
 * timeout) is retried up to this many attempts, then goes to `review`.
 * Stays under the queue's 6 deliveries (max_retries 5), so it never reaches
 * the DLQ for this reason.
 */
export const DECISIONS_MAX_ATTEMPTS = 4;
const DECISIONS_RETRY_DEFAULT_S = 60;
const DECISIONS_RETRY_MAX_S = 300;
const DECISIONS_RETRY_JITTER_S = 30;

/** True for failures worth retrying: rate limits, server errors, timeouts and network errors. */
export function isTransientDecisionsError(status: number | undefined): boolean {
  return status === undefined || status === 429 || status >= 500;
}

/**
 * How long to wait before asking again: what a 429 asks for ("retry in 34s"),
 * else a minute, plus 0–30 s of jitter so a burst doesn't come back at once.
 */
export function decisionsRetryDelay(error: string, random: () => number = Math.random): number {
  const asked = Number(error.match(/retry in (\d+(?:\.\d+)?)\s*s/i)?.[1]);
  const base = Number.isFinite(asked) && asked > 0 ? Math.ceil(asked) : DECISIONS_RETRY_DEFAULT_S;
  return Math.min(DECISIONS_RETRY_MAX_S, base + Math.floor(random() * (DECISIONS_RETRY_JITTER_S + 1)));
}

/** A claimed comment that passed the checks, waiting for (or holding) its label. */
interface Prepared {
  msg: Message<CommentMessage>;
  reel: ReelRow;
  attempts: number;
  cls: Classification;
  now: number;
  /** Set when the Decisions call failed for a temporary reason: retry the message after this many seconds. */
  retryIn?: number;
  retryReason?: string;
}

/**
 * comments-in consumer, in three passes so a batch costs at most one
 * Decisions API call per Reel:
 *   1. per message: claim → Reel enabled? → not expired?
 *   2. every comment with text → Decisions API (grouped per Reel); no
 *      keyword match ever decides a DM
 *   3. per message: label → (wants_link) not paused? → one DM per user per
 *      Reel → hourly budget → private reply (or dry run) → queue a delayed
 *      public reply once the DM outcome is final
 */
export async function handleComments(batch: MessageBatch<CommentMessage>, env: Env) {
  const ready: Prepared[] = [];
  for (const msg of batch.messages) {
    const p = await prepare(msg, env);
    if (p) ready.push(p);
  }
  await classifyUnclear(ready, env);
  for (const p of ready) {
    if (p.retryIn !== undefined) await holdForDecisions(p, env);
    else await finish(p, env);
  }
}

/** Put a comment back to `pending` and retry its message once Gemini has room again. */
async function holdForDecisions(p: Prepared, env: Env) {
  const c = p.msg.body;
  try {
    await setDmStatus(env.DB, c.comment_id, "pending", Date.now(), p.retryReason ?? "decisions_retry");
  } catch (err) {
    // Row stays `sending`; the reconciler moves it back after 10 minutes.
    log("error", "consumer.hold_failed", { comment_id: c.comment_id, error: String(err) });
  }
  log("info", "consumer.decisions_retry", { comment_id: c.comment_id, attempts: p.attempts, retry_in_s: p.retryIn });
  p.msg.retry({ delaySeconds: p.retryIn });
}

/** Is the post a Reel we handle, added just now if needed? If not, the message is acked or retried. */
async function reelFound(msg: Message<CommentMessage>, env: Env, now: number): Promise<boolean> {
  const c = msg.body;
  let found: Awaited<ReturnType<typeof ensureReel>>;
  try {
    found = await ensureReel(env, c.media_id, now);
  } catch (err) {
    log("error", "consumer.lookup_failed", { comment_id: c.comment_id, media_id: c.media_id, error: String(err) });
    found = "retry";
  }
  if (found === "known") return true;
  if (found === "retry" && msg.attempts < LOOKUP_MAX_ATTEMPTS) msg.retry({ delaySeconds: LOOKUP_RETRY_DELAY_S });
  else msg.ack();
  return false;
}

/** Pass 1. Returns null when the message is already acked or retried. */
async function prepare(msg: Message<CommentMessage>, env: Env): Promise<Prepared | null> {
  const c = msg.body;
  const now = Date.now();

  // Before anything is stored: comments on photos and old posts leave no row.
  if (c.unknown_reel && !(await reelFound(msg, env, now))) return null;

  // Claim. If the claim itself fails, nothing is recorded yet: retry.
  let claim: Awaited<ReturnType<typeof claimComment>>;
  try {
    claim = await claimComment(env.DB, c, now);
  } catch (err) {
    log("error", "consumer.claim_failed", { comment_id: c.comment_id, error: String(err) });
    msg.retry({ delaySeconds: CLAIM_RETRY_DELAY_S });
    return null;
  }
  if (claim === null) {
    log("info", "consumer.duplicate_dropped", { comment_id: c.comment_id });
    msg.ack();
    return null;
  }

  try {
    const reel = await getReel(env.DB, c.media_id);
    // Another creator's Reel: never answered with our token.
    if (!reel || !reel.enabled || !isOwnReel(env, reel)) {
      await setDmStatus(env.DB, c.comment_id, "skipped", now, "reel_disabled");
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason: "reel_disabled" });
      msg.ack();
      return null;
    }
    if (now - c.ts > EXPIRE_AFTER_MS) {
      await setDmStatus(env.DB, c.comment_id, "expired", now);
      log("info", "consumer.expired", { comment_id: c.comment_id });
      msg.ack();
      return null;
    }
    const cls: Classification = claim.approved
      ? { label: "wants_link", confidence: 1, source: "manual", unclear: false }
      : claim.decided
        ? { label: "wants_link", confidence: claim.decided.confidence, source: "decisions", unclear: false }
        : initialClassification(c.text);
    return { msg, reel, attempts: claim.attempts, cls, now };
  } catch (err) {
    await releaseAfterError(env, msg, claim.attempts, err, false);
    return null;
  }
}

/**
 * Pass 2. Ask the Decisions API about every comment that has text, one call
 * per Reel. Nobody gets a DM the API didn't approve:
 * - temporary failure (429, 5xx, timeout): the comments are retried later,
 *   up to DECISIONS_MAX_ATTEMPTS, then go to `review`
 * - other failures (400, safety block) and no GEMINI_API_KEY: `review`
 */
async function classifyUnclear(ready: Prepared[], env: Env) {
  const unclear = ready.filter((p) => p.cls.unclear);
  if (unclear.length === 0) return;
  if (!env.GEMINI_API_KEY) {
    log("warn", "decisions.no_api_key", { comments: unclear.length });
    for (const p of unclear) p.cls = { ...p.cls, unclear: false };
    return;
  }

  const byReel = new Map<string, Prepared[]>();
  for (const p of unclear) {
    const list = byReel.get(p.reel.media_id) ?? [];
    list.push(p);
    byReel.set(p.reel.media_id, list);
  }

  for (const [mediaId, group] of byReel) {
    const outcome = await decide(
      env.GEMINI_API_KEY,
      { title: group[0].reel.title, requestPhrases: parseKeywords(group[0].reel.keywords), askLike: likesEnabled(env) },
      group.map((p) => ({ id: p.msg.body.comment_id, text: p.msg.body.text ?? "" })),
    );
    if (!outcome.ok) {
      log("warn", "decisions.failed", { media_id: mediaId, comments: group.length, status: outcome.status, error: outcome.error });
      await notify(
        env,
        outcome.status === 429 ? "decisions.rate_limited" : "decisions.failed",
        outcome.status === 429
          ? `Gemini Decisions API is rate limiting (429). Comments are being retried, then sent to review.`
          : `Gemini Decisions API failed (${outcome.status ?? "network error"}): ${outcome.error.slice(0, 300)}`,
        { media_id: mediaId, comments: group.length, status: outcome.status },
        { cooldownS: ALERT_COOLDOWN_S },
      );
    }
    const retryIn =
      !outcome.ok && isTransientDecisionsError(outcome.status) ? decisionsRetryDelay(outcome.error) : undefined;
    for (const p of group) {
      if (!outcome.ok && retryIn !== undefined && p.attempts < DECISIONS_MAX_ATTEMPTS) {
        p.retryIn = retryIn;
        p.retryReason = `decisions_retry:${outcome.status ?? "network"}`;
        continue;
      }
      const r = outcome.ok ? outcome.results.get(p.msg.body.comment_id) : undefined;
      p.cls = r
        ? { label: r.label, confidence: r.confidence, source: "decisions", unclear: false, like: r.like }
        : { label: "review", confidence: null, source: "fallback", unclear: false };
    }
    if (outcome.ok) {
      log("info", "decisions.classified", {
        media_id: mediaId,
        comments: group.length,
        labels: group.map((p) => p.cls.label),
      });
    }
  }
}

/**
 * The public reply was the comment's only response and the queue refused it:
 * put the comment back to `pending` and retry it, rather than ack with nothing sent.
 */
async function retryUnqueuedReply(p: Prepared, env: Env) {
  const c = p.msg.body;
  await setDmStatus(env.DB, c.comment_id, "pending", Date.now(), "reply_queue_failed");
  log("warn", "consumer.reply_retry", { comment_id: c.comment_id });
  p.msg.retry({ delaySeconds: CLAIM_RETRY_DELAY_S });
}

/** Pass 3: record the label and run the DM path. */
async function finish(p: Prepared, env: Env) {
  const { msg, reel, attempts, cls, now } = p;
  const c = msg.body;
  let reserved = false; // holds a dm_recipients row
  let igCalled = false; // Instagram may have sent the DM

  try {
    await setLabel(env.DB, c.comment_id, cls, now);
    await maybeQueueLike(env, c.comment_id, cls.like, c.text, cls.label);

    // DMs off (DMS_ENABLED), or a Reel found by itself with no link set yet:
    // a link request, sure or not, gets a public reply like any other comment
    // ("Part 2?" gets the coming-soon reply).
    if ((cls.label === "wants_link" || cls.label === "review") && (!dmsEnabled(env) || !reel.dm_template.trim())) {
      const reason = dmsEnabled(env) ? "no_dm_offer" : "dms_off";
      if (!(await maybeQueueReply(env, c.comment_id, replyKind("skipped", "other", c.text, env.IG_USERNAME), reel.public_reply_rate, now))) {
        return retryUnqueuedReply(p, env);
      }
      await setDmStatus(env.DB, c.comment_id, "skipped", now, reason);
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason, label: cls.label });
      return msg.ack();
    }

    // Only confident link requests get a DM
    if (cls.label === "review") {
      await setDmStatus(env.DB, c.comment_id, "review", now);
      log("info", "consumer.review", { comment_id: c.comment_id, source: cls.source, confidence: cls.confidence });
      return msg.ack();
    }
    if (cls.label !== "wants_link") {
      if (!(await maybeQueueReply(env, c.comment_id, replyKind("skipped", cls.label, c.text, env.IG_USERNAME), reel.public_reply_rate, now))) {
        return retryUnqueuedReply(p, env);
      }
      await setDmStatus(env.DB, c.comment_id, "skipped", now, `label:${cls.label}`);
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason: cls.label, source: cls.source });
      return msg.ack();
    }

    // Paused in the dashboard, maybe for days: the row waits, and the reconciler
    // requeues it after resume. A retried message would end in the DLQ instead, so this
    // comes before the kill switch.
    if ((await ownSettings(env)).paused) {
      await setDmStatus(env.DB, c.comment_id, "pending", now, "paused_by_creator");
      log("info", "consumer.paused_by_creator", { comment_id: c.comment_id });
      return msg.ack();
    }

    // Kill switch / paused after an auth or permission error
    const paused = await env.TOKENS.get(PAUSED_KEY);
    if (paused) {
      await setDmStatus(env.DB, c.comment_id, "pending", now, "paused");
      log("warn", "consumer.paused", { comment_id: c.comment_id, paused });
      return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
    }

    // One DM per user per Reel
    if (!(await addRecipient(env.DB, c.media_id, c.user_id, c.comment_id, now))) {
      await setDmStatus(env.DB, c.comment_id, "duplicate_user", now);
      log("info", "consumer.duplicate_user", { comment_id: c.comment_id, user_id: c.user_id });
      await maybeQueueReply(env, c.comment_id, null, 0, now); // one reply per person is enough
      return msg.ack();
    }
    reserved = true;

    // Hourly budget
    if ((await dmBudgetLeft(env, now)) <= 0) {
      await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
      reserved = false;
      await setDmStatus(env.DB, c.comment_id, "pending", now, "budget_exhausted");
      const delay = await budgetRetryDelay(env);
      log("info", "consumer.budget_exhausted", { comment_id: c.comment_id, retry_in_s: delay });
      return msg.retry({ delaySeconds: delay });
    }

    // Send (or pretend to)
    if (isDryRun(env)) {
      await markSent(env.DB, c.comment_id, "dry_run", now);
      log("info", "consumer.dry_run_dm", { comment_id: c.comment_id, text: reel.dm_template });
      await maybeQueueReply(env, c.comment_id, "dm_sent", reel.public_reply_rate, now);
      return msg.ack();
    }

    const token = await getAccessToken(env);
    if (!token) {
      return await pauseAndRetry("no_access_token");
    }

    igCalled = true;
    const res = await sendPrivateReply(env, token, c.comment_id, reel.dm_template);
    await noteUsage(env, res.usagePct);
    await handleIgResult(res);
  } catch (err) {
    if (igCalled) {
      // The DM may have gone out. Leave the row in `sending`; the reconciler
      // retries it later and Meta rejects a second private reply.
      log("error", "consumer.process_failed", { comment_id: c.comment_id, error: String(err), ig_called: true });
      return msg.ack();
    }
    await releaseAfterError(env, msg, attempts, err, reserved);
  }

  async function handleIgResult(res: IgResult) {
    const fields = {
      comment_id: c.comment_id,
      outcome: res.outcome,
      status: res.status,
      code: res.code,
      subcode: res.subcode,
      body: res.body,
    };
    switch (res.outcome) {
      case "ok":
        await markSent(env.DB, c.comment_id, "sent", now);
        log("info", "consumer.dm_sent", { comment_id: c.comment_id });
        await maybeQueueReply(env, c.comment_id, "dm_sent", reel.public_reply_rate, now);
        return msg.ack();
      case "already_sent":
        // An earlier attempt got through but crashed before queueing the reply.
        // If one is queued already, the replies consumer posts it only once.
        await markSent(env.DB, c.comment_id, "sent", now, "already_replied");
        log("warn", "consumer.dm_already_sent", fields);
        await maybeQueueReply(env, c.comment_id, "dm_sent", reel.public_reply_rate, now);
        return msg.ack();
      case "rate_limited":
      case "spam_blocked": {
        await release(`${res.outcome}:${res.code ?? res.status}`);
        const delay = rateLimitDelay();
        log("warn", "consumer.ig_rate_limited", { ...fields, retry_in_s: delay });
        await notify(
          env,
          `consumer.ig_${res.outcome}`,
          res.outcome === "spam_blocked"
            ? `Instagram flagged a DM as spam (code ${res.code ?? res.status}). DMs are backing off and retrying.`
            : `Instagram is rate limiting DMs (code ${res.code ?? res.status}). Retrying in about ${Math.round(delay / 60)} min.`,
          fields,
          { cooldownS: ALERT_COOLDOWN_S },
        );
        return msg.retry({ delaySeconds: delay });
      }
      case "transient": {
        await release(`transient:${res.status} ${res.message ?? ""}`.slice(0, 500));
        const delay = backoffDelay(attempts);
        log("warn", "consumer.ig_transient", { ...fields, message: res.message, retry_in_s: delay });
        return msg.retry({ delaySeconds: delay });
      }
      case "auth":
      case "permission":
        log("error", "consumer.ig_setup_error", fields);
        return pauseAndRetry(`${res.outcome}:${res.code}`);
      case "permanent":
        await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
        await setDmStatus(env.DB, c.comment_id, "failed", now, `${res.code ?? res.status}: ${res.message ?? ""}`.slice(0, 500));
        log("warn", "consumer.dm_failed", fields);
        return msg.ack();
    }
  }

  /** Back to pending and give up this user's DM reservation, so a retry can take it again. */
  async function release(reason: string) {
    await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
    await setDmStatus(env.DB, c.comment_id, "pending", now, reason);
  }

  /** Stop all sending until someone calls POST /admin/resume. */
  async function pauseAndRetry(reason: string) {
    await env.TOKENS.put(PAUSED_KEY, JSON.stringify({ reason, at: now }));
    await release(`paused:${reason}`);
    await notify(env, "consumer.paused_sending", `Paused all sending: ${reason}. Store a valid token, then delete the "paused" KV key.`, { reason });
    msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
  }
}

/** An unexpected error before Instagram was called: back to pending and retry. */
async function releaseAfterError(
  env: Env,
  msg: Message<CommentMessage>,
  attempts: number,
  err: unknown,
  reserved: boolean,
) {
  const c = msg.body;
  log("error", "consumer.process_failed", { comment_id: c.comment_id, error: String(err), ig_called: false });
  try {
    if (reserved) await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
    await setDmStatus(env.DB, c.comment_id, "pending", Date.now(), String(err).slice(0, 500));
  } catch {
    // Row stays `sending`; the reconciler moves it back after 10 minutes.
  }
  msg.retry({ delaySeconds: backoffDelay(attempts) });
}
