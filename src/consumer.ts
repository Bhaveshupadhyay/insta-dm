import { classifyByKeywords, parseKeywords } from "./classify";
import {
  addRecipient,
  claimComment,
  getReel,
  markSent,
  removeRecipient,
  setDmStatus,
  setLabel,
} from "./db";
import { getAccessToken, PAUSED_KEY, sendPrivateReply, type IgResult } from "./instagram";
import { log } from "./log";
import { backoffDelay, budgetRetryDelay, dmBudgetLeft, noteUsage, rateLimitDelay } from "./ratelimit";
import { isDryRun, type CommentMessage, type Env } from "./types";

/** Private replies are allowed for 7 days; stop at 6.5 for a safety margin. */
export const EXPIRE_AFTER_MS = 6.5 * 24 * 60 * 60 * 1000;

const CLAIM_RETRY_DELAY_S = 30;
const PAUSED_RETRY_DELAY_S = 900;

/**
 * comments-in consumer:
 * claim → Reel enabled? → not expired? → classify → (wants_link) not paused?
 * → one DM per user per Reel → hourly budget → private reply (or dry run).
 * Public replies arrive in Phase 4.
 */
export async function handleComments(batch: MessageBatch<CommentMessage>, env: Env) {
  for (const msg of batch.messages) {
    await processOne(msg, env);
  }
}

async function processOne(msg: Message<CommentMessage>, env: Env) {
  const c = msg.body;
  const now = Date.now();

  // 1. Claim. If the claim itself fails, nothing is recorded yet: retry.
  let attempts: number | null;
  try {
    attempts = await claimComment(env.DB, c, now);
  } catch (err) {
    log("error", "consumer.claim_failed", { comment_id: c.comment_id, error: String(err) });
    msg.retry({ delaySeconds: CLAIM_RETRY_DELAY_S });
    return;
  }
  if (attempts === null) {
    log("info", "consumer.duplicate_dropped", { comment_id: c.comment_id });
    msg.ack();
    return;
  }

  let reserved = false; // holds a dm_recipients row
  let igCalled = false; // Instagram may have sent the DM
  try {
    // 2. Checks
    const reel = await getReel(env.DB, c.media_id);
    if (!reel || !reel.enabled) {
      await setDmStatus(env.DB, c.comment_id, "skipped", now, "reel_disabled");
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason: "reel_disabled" });
      return msg.ack();
    }
    if (now - c.ts > EXPIRE_AFTER_MS) {
      await setDmStatus(env.DB, c.comment_id, "expired", now);
      log("info", "consumer.expired", { comment_id: c.comment_id });
      return msg.ack();
    }

    // 3. Classify (keyword rules; Phase 3 adds the Decisions API for unclear ones)
    const cls = classifyByKeywords(c.text, parseKeywords(reel.keywords));
    await setLabel(env.DB, c.comment_id, cls, now);

    // 4. Only confident link requests get a DM
    if (cls.label === "review") {
      await setDmStatus(env.DB, c.comment_id, "review", now);
      log("info", "consumer.review", { comment_id: c.comment_id });
      return msg.ack();
    }
    if (cls.label !== "wants_link") {
      await setDmStatus(env.DB, c.comment_id, "skipped", now, `label:${cls.label}`);
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason: cls.label });
      return msg.ack();
    }

    // Kill switch / paused after an auth or permission error
    const paused = await env.TOKENS.get(PAUSED_KEY);
    if (paused) {
      await setDmStatus(env.DB, c.comment_id, "pending", now, "paused");
      log("warn", "consumer.paused", { comment_id: c.comment_id, paused });
      return msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
    }

    // 5. One DM per user per Reel
    if (!(await addRecipient(env.DB, c.media_id, c.user_id, c.comment_id, now))) {
      await setDmStatus(env.DB, c.comment_id, "duplicate_user", now);
      log("info", "consumer.duplicate_user", { comment_id: c.comment_id, user_id: c.user_id });
      return msg.ack();
    }
    reserved = true;

    // 6. Hourly budget
    if ((await dmBudgetLeft(env, now)) <= 0) {
      await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
      reserved = false;
      await setDmStatus(env.DB, c.comment_id, "pending", now, "budget_exhausted");
      const delay = await budgetRetryDelay(env);
      log("info", "consumer.budget_exhausted", { comment_id: c.comment_id, retry_in_s: delay });
      return msg.retry({ delaySeconds: delay });
    }

    // 7. Send (or pretend to)
    if (isDryRun(env)) {
      await markSent(env.DB, c.comment_id, "dry_run", now);
      log("info", "consumer.dry_run_dm", { comment_id: c.comment_id, text: reel.dm_template });
      return msg.ack();
    }

    const token = await getAccessToken(env);
    if (!token) {
      return await pauseAndRetry(env, msg, "no_access_token", now);
    }

    igCalled = true;
    const res = await sendPrivateReply(env, token, c.comment_id, reel.dm_template);
    await noteUsage(env, res.usagePct);
    await handleIgResult(env, msg, res, attempts, now);
  } catch (err) {
    log("error", "consumer.process_failed", { comment_id: c.comment_id, error: String(err), ig_called: igCalled });
    if (igCalled) {
      // The DM may have gone out. Leave the row in `sending`; the reconciler
      // retries it later and Meta rejects a second private reply.
      return msg.ack();
    }
    try {
      if (reserved) await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
      await setDmStatus(env.DB, c.comment_id, "pending", Date.now(), String(err).slice(0, 500));
    } catch {
      // Row stays `sending`; the reconciler moves it back after 10 minutes.
    }
    msg.retry({ delaySeconds: backoffDelay(attempts) });
  }

  async function handleIgResult(env: Env, msg: Message<CommentMessage>, res: IgResult, attempts: number, now: number) {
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
        return msg.ack();
      case "already_sent":
        await markSent(env.DB, c.comment_id, "sent", now, "already_replied");
        log("warn", "consumer.dm_already_sent", fields);
        return msg.ack();
      case "rate_limited": {
        await release(env, now, `rate_limited:${res.code ?? res.status}`);
        const delay = rateLimitDelay();
        log("warn", "consumer.ig_rate_limited", { ...fields, retry_in_s: delay });
        return msg.retry({ delaySeconds: delay });
      }
      case "transient": {
        await release(env, now, `transient:${res.status} ${res.message ?? ""}`.slice(0, 500));
        const delay = backoffDelay(attempts);
        log("warn", "consumer.ig_transient", { ...fields, message: res.message, retry_in_s: delay });
        return msg.retry({ delaySeconds: delay });
      }
      case "auth":
      case "permission":
        log("error", "consumer.ig_setup_error", fields);
        return pauseAndRetry(env, msg, `${res.outcome}:${res.code}`, now);
      case "permanent":
        await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
        await setDmStatus(env.DB, c.comment_id, "failed", now, `${res.code ?? res.status}: ${res.message ?? ""}`.slice(0, 500));
        log("warn", "consumer.dm_failed", fields);
        return msg.ack();
    }
  }

  /** Back to pending and give up this user's DM reservation, so a retry can take it again. */
  async function release(env: Env, now: number, reason: string) {
    await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
    await setDmStatus(env.DB, c.comment_id, "pending", now, reason);
  }

  /** Stop all sending until someone resumes (Phase 6 adds /admin/resume). */
  async function pauseAndRetry(env: Env, msg: Message<CommentMessage>, reason: string, now: number) {
    await env.TOKENS.put(PAUSED_KEY, JSON.stringify({ reason, at: now }));
    await release(env, now, `paused:${reason}`);
    log("error", "consumer.paused_sending", { reason, alert: true });
    msg.retry({ delaySeconds: PAUSED_RETRY_DELAY_S });
  }
}
