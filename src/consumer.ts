import { notify } from "./alerts";
import { classifyByKeywords, parseKeywords, type Classification } from "./classify";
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
import { getAccessToken, PAUSED_KEY, sendPrivateReply, type IgResult } from "./instagram";
import { log } from "./log";
import { maybeQueueReply, replyKind } from "./replies";
import { backoffDelay, budgetRetryDelay, dmBudgetLeft, noteUsage, rateLimitDelay } from "./ratelimit";
import { isDryRun, type CommentMessage, type Env, type ReelRow } from "./types";

/** Private replies are allowed for 7 days; stop at 6.5 for a safety margin. */
export const EXPIRE_AFTER_MS = 6.5 * 24 * 60 * 60 * 1000;

const CLAIM_RETRY_DELAY_S = 30;
const PAUSED_RETRY_DELAY_S = 900;

/** A claimed comment that passed the checks and has a keyword classification. */
interface Prepared {
  msg: Message<CommentMessage>;
  reel: ReelRow;
  attempts: number;
  cls: Classification;
  now: number;
}

/**
 * comments-in consumer, in three passes so a batch costs at most one
 * Decisions API call per Reel:
 *   1. per message: claim → Reel enabled? → not expired? → keyword rules
 *   2. unclear comments → Decisions API (grouped per Reel)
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
    await finish(p, env);
  }
}

/** Pass 1. Returns null when the message is already acked or retried. */
async function prepare(msg: Message<CommentMessage>, env: Env): Promise<Prepared | null> {
  const c = msg.body;
  const now = Date.now();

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
    if (!reel || !reel.enabled) {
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
      : classifyByKeywords(c.text, parseKeywords(reel.keywords));
    return { msg, reel, attempts: claim.attempts, cls, now };
  } catch (err) {
    await releaseAfterError(env, msg, claim.attempts, err, false);
    return null;
  }
}

/**
 * Pass 2. Ask the Decisions API about comments the keyword rules couldn't
 * decide, one call per Reel. Without GEMINI_API_KEY the keyword labels stand.
 * If the call fails, unclear comments go to `review` so none is dropped
 * silently, and the DM path never waits on Gemini.
 */
async function classifyUnclear(ready: Prepared[], env: Env) {
  const unclear = ready.filter((p) => p.cls.unclear);
  if (unclear.length === 0 || !env.GEMINI_API_KEY) return;

  const byReel = new Map<string, Prepared[]>();
  for (const p of unclear) {
    const list = byReel.get(p.reel.media_id) ?? [];
    list.push(p);
    byReel.set(p.reel.media_id, list);
  }

  for (const [mediaId, group] of byReel) {
    const outcome = await decide(
      env.GEMINI_API_KEY,
      group[0].reel.title,
      group.map((p) => ({ id: p.msg.body.comment_id, text: p.msg.body.text ?? "" })),
    );
    if (!outcome.ok) {
      log("warn", "decisions.failed", { media_id: mediaId, comments: group.length, status: outcome.status, error: outcome.error });
    }
    for (const p of group) {
      const r = outcome.ok ? outcome.results.get(p.msg.body.comment_id) : undefined;
      p.cls = r
        ? { label: r.label, confidence: r.confidence, source: "decisions", unclear: false }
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

/** Pass 3: record the label and run the DM path. */
async function finish(p: Prepared, env: Env) {
  const { msg, reel, attempts, cls, now } = p;
  const c = msg.body;
  let reserved = false; // holds a dm_recipients row
  let igCalled = false; // Instagram may have sent the DM

  try {
    await setLabel(env.DB, c.comment_id, cls, now);

    // Only confident link requests get a DM
    if (cls.label === "review") {
      await setDmStatus(env.DB, c.comment_id, "review", now);
      log("info", "consumer.review", { comment_id: c.comment_id, source: cls.source, confidence: cls.confidence });
      return msg.ack();
    }
    if (cls.label !== "wants_link") {
      await setDmStatus(env.DB, c.comment_id, "skipped", now, `label:${cls.label}`);
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason: cls.label, source: cls.source });
      await maybeQueueReply(env, c.comment_id, replyKind("skipped", cls.label), reel.public_reply_rate, now);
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
