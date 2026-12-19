import { alertFor, isOwnReel, loadAccount, pauseOnTokenError, stopped, type Account } from "./accounts";
import { notify } from "./alerts";
import { initialClassification, parseKeywords, reelContext, type Classification } from "./classify";
import {
  addRecipient,
  claimComment,
  getReel,
  markSent,
  removeRecipient,
  savedCta,
  setDmStatus,
  setLabel,
} from "./db";
import { withFooter } from "./dm-text";
import { decide } from "./decisions";
import { ensureReel } from "./discover";
import { sendPrivateReply, type IgResult } from "./instagram";
import { log } from "./log";
import { maybeQueueLike } from "./likes";
import { maybeQueueReply, replyKind } from "./replies";
import { backoffDelay, budgetRetryDelay, dmBudgetLeft, noteUsage, rateLimitDelay } from "./ratelimit";
import { dmsEnabled, isDryRun, likesEnabled, type CommentMessage, type CtaRow, type Env, type ReelRow } from "./types";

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
  /** What the creator offers on this Reel; null when they haven't saved it. */
  cta: CtaRow | null;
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
 *   2. every comment with text → Decisions API (grouped per Reel), asked
 *      about the creator's offer. Only a keyword the creator marked as exact,
 *      commented on its own, decides a DM without it
 *   3. per message: label → (wants_link) not paused? → one DM per user per
 *      Reel → hourly budget → private reply (or dry run) → queue a delayed
 *      public reply once the DM outcome is final
 *
 * Everything in pass 3 is the Reel owner's: token, username, pause, budget.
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
    found = await ensureReel(env, c.media_id, now, c.account_id);
  } catch (err) {
    log("error", "consumer.lookup_failed", { comment_id: c.comment_id, media_id: c.media_id, error: String(err) });
    found = "retry";
  }
  if (found === "known") return true;
  if (found === "retry" && msg.attempts < LOOKUP_MAX_ATTEMPTS) msg.retry({ delaySeconds: LOOKUP_RETRY_DELAY_S });
  else msg.ack();
  return false;
}

/** A connected account's comment, when the account or the Reel is gone: its data was deleted, so keep none. */
async function forget(msg: Message<CommentMessage>, env: Env) {
  await env.DB.prepare("DELETE FROM comments WHERE comment_id = ?").bind(msg.body.comment_id).run();
  log("info", "consumer.account_gone", { comment_id: msg.body.comment_id });
  msg.ack();
}

/**
 * May a connected account's comment be stored? Not once the creator has disconnected,
 * nor on a post we just added: its automation is off until they turn it on.
 */
async function mayStore(c: CommentMessage, env: Env): Promise<boolean> {
  if (!c.account_id) return true;
  const reel = await getReel(env.DB, c.media_id);
  return reel?.ig_user_id === c.account_id && !(c.unknown_reel && !reel.enabled) && (await loadAccount(env, c.account_id)) !== null;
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
    if (!(await mayStore(c, env))) {
      log("info", "consumer.not_stored", { comment_id: c.comment_id, account_id: c.account_id });
      msg.ack();
      return null;
    }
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
    if (!reel && c.account_id) {
      await forget(msg, env);
      return null;
    }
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
    const cta = await savedCta(env.DB, c.media_id);
    const cls: Classification = claim.approved
      ? { label: "wants_link", confidence: 1, source: "manual", unclear: false }
      : claim.decided
        ? { label: "wants_link", confidence: claim.decided.confidence, source: claim.decided.source, unclear: false }
        : initialClassification(c.text, parseKeywords(cta?.strict_keywords));
    return { msg, reel, cta, attempts: claim.attempts, cls, now };
  } catch (err) {
    await releaseAfterError(env, msg, claim.attempts, err, false);
    return null;
  }
}

/**
 * Pass 2. Ask the Decisions API about every comment that has text, one call
 * per Reel. None of these gets a DM the API didn't approve:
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
      { ...reelContext(group[0].reel, group[0].cta), askLike: likesEnabled(env) && isOwnReel(env, group[0].reel) },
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
    const account = await loadAccount(env, reel.ig_user_id);
    if (!account) return await forget(msg, env);
    await run(account);
  } catch (err) {
    if (igCalled) {
      // The DM may have gone out. Leave the row in `sending`; the reconciler
      // retries it later and Meta rejects a second private reply.
      log("error", "consumer.process_failed", { comment_id: c.comment_id, error: String(err), ig_called: true });
      return msg.ack();
    }
    await releaseAfterError(env, msg, attempts, err, reserved);
  }

  async function run(acct: Account) {
    await setLabel(env.DB, c.comment_id, cls, now);
    await maybeQueueLike(env, c.comment_id, cls.like, c.text, cls.label);

    // DMs off (DMS_ENABLED), or a Reel found by itself with no link set yet:
    // a link request, sure or not, gets a public reply like any other comment
    // ("Part 2?" gets the coming-soon reply).
    if ((cls.label === "wants_link" || cls.label === "review") && (!dmsEnabled(env) || !reel.dm_template.trim())) {
      const reason = dmsEnabled(env) ? "no_dm_offer" : "dms_off";
      if (!(await maybeQueueReply(env, c.comment_id, replyKind("skipped", "other", c.text, acct.username), reel.public_reply_rate, now))) {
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
      if (!(await maybeQueueReply(env, c.comment_id, replyKind("skipped", cls.label, c.text, acct.username), reel.public_reply_rate, now))) {
        return retryUnqueuedReply(p, env);
      }
      await setDmStatus(env.DB, c.comment_id, "skipped", now, `label:${cls.label}`);
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason: cls.label, source: cls.source });
      return msg.ack();
    }

    // Paused in the dashboard, maybe for days: the row waits, and the reconciler
    // requeues it after resume. A retried message would end in the DLQ instead, so this
    // comes before the kill switch.
    if (acct.paused) {
      await setDmStatus(env.DB, c.comment_id, "pending", now, "paused_by_creator");
      log("info", "consumer.paused_by_creator", { comment_id: c.comment_id });
      return msg.ack();
    }

    // Kill switch / paused after an auth or permission error
    const paused = await stopped(env, acct.id);
    if (paused) {
      await setDmStatus(env.DB, c.comment_id, "pending", now, "paused");
      log("warn", "consumer.paused", { comment_id: c.comment_id, paused });
      return wait(acct, PAUSED_RETRY_DELAY_S);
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
    if ((await dmBudgetLeft(env, now, acct.id)) <= 0) {
      await removeRecipient(env.DB, c.media_id, c.user_id, c.comment_id);
      reserved = false;
      await setDmStatus(env.DB, c.comment_id, "pending", now, "budget_exhausted");
      const delay = await budgetRetryDelay(env, acct.id);
      log("info", "consumer.budget_exhausted", { comment_id: c.comment_id, account_id: acct.id, retry_in_s: delay });
      return wait(acct, delay);
    }

    // Send (or pretend to)
    if (isDryRun(env)) {
      await markSent(env.DB, c.comment_id, "dry_run", now);
      log("info", "consumer.dry_run_dm", { comment_id: c.comment_id, text: withFooter(reel.dm_template, acct.dmFooter) });
      await maybeQueueReply(env, c.comment_id, "dm_sent", reel.public_reply_rate, now);
      return msg.ack();
    }

    const token = await acct.token();
    if (!token) {
      return await pauseAndRetry(acct, "no_access_token");
    }

    igCalled = true;
    const res = await sendPrivateReply(acct.api, token, c.comment_id, withFooter(reel.dm_template, acct.dmFooter));
    await noteUsage(env, acct.id, res.usagePct);
    await handleIgResult(acct, res);
  }

  /**
   * The row waits as `pending`. Our own comes back by its message, as ever; another
   * account's by the reconciler, so a long wait doesn't end in the dead-letter queue.
   */
  function wait(acct: Account, delaySeconds: number) {
    return acct.own ? msg.retry({ delaySeconds }) : msg.ack();
  }

  async function handleIgResult(acct: Account, res: IgResult) {
    const alert = alertFor(acct, `consumer.ig_${res.outcome}`);
    const fields = {
      account_id: acct.id,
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
            ? `${alert.prefix}Instagram flagged a DM as spam (code ${res.code ?? res.status}). DMs are backing off and retrying.`
            : `${alert.prefix}Instagram is rate limiting DMs (code ${res.code ?? res.status}). Retrying in about ${Math.round(delay / 60)} min.`,
          fields,
          { cooldownS: ALERT_COOLDOWN_S, throttleKey: alert.throttleKey },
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
        return pauseAndRetry(acct, `${res.outcome}:${res.code}`);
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

  /** Stop sending for this account: our own until POST /admin/resume, another until it connects again or resumes. */
  async function pauseAndRetry(acct: Account, reason: string) {
    await release(`paused:${reason}`);
    await pauseOnTokenError(env, acct, reason, now, {
      event: "consumer.paused_sending",
      text: `Paused sending for your own account: ${reason}. Store a valid token, then delete the "paused" KV key.`,
      fields: { reason },
    });
    wait(acct, PAUSED_RETRY_DELAY_S);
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
