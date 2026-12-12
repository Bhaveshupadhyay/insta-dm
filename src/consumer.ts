import { claimComment, getReel, setDmStatus } from "./db";
import { log } from "./log";
import { isDryRun, type CommentMessage, type Env } from "./types";

/** Private replies are allowed for 7 days; stop at 6.5 for a safety margin. */
export const EXPIRE_AFTER_MS = 6.5 * 24 * 60 * 60 * 1000;

const CLAIM_RETRY_DELAY_S = 30;

/**
 * comments-in consumer.
 *
 * Phase 1: claim → Reel enabled? → not expired? → leave the row `pending` for
 * the DM path (phase 2). Nothing is sent to Instagram yet.
 */
export async function handleComments(batch: MessageBatch<CommentMessage>, env: Env) {
  for (const msg of batch.messages) {
    await processOne(msg, env);
  }
}

async function processOne(msg: Message<CommentMessage>, env: Env) {
  const c = msg.body;
  const now = Date.now();

  // 1. Claim. If the insert itself fails, nothing is recorded yet: retry.
  let claimed: boolean;
  try {
    claimed = await claimComment(env.DB, c, now);
  } catch (err) {
    log("error", "consumer.claim_failed", { comment_id: c.comment_id, error: String(err) });
    msg.retry({ delaySeconds: CLAIM_RETRY_DELAY_S });
    return;
  }
  if (!claimed) {
    log("info", "consumer.duplicate_dropped", { comment_id: c.comment_id });
    msg.ack();
    return;
  }

  // From here the row exists. On error, hand it back as `pending` and ack;
  // the reconciler (phase 5) requeues pending rows. A retry would only hit
  // the claim conflict and be dropped.
  try {
    const reel = await getReel(env.DB, c.media_id);
    if (!reel || !reel.enabled) {
      await setDmStatus(env.DB, c.comment_id, "skipped", now, "reel_disabled");
      log("info", "consumer.skipped", { comment_id: c.comment_id, reason: "reel_disabled" });
    } else if (now - c.ts > EXPIRE_AFTER_MS) {
      await setDmStatus(env.DB, c.comment_id, "expired", now);
      log("info", "consumer.expired", { comment_id: c.comment_id });
    } else {
      // Phase 2 continues here: classify → dedupe → rate budget → private reply.
      await setDmStatus(env.DB, c.comment_id, "pending", now);
      log("info", "consumer.claimed", {
        comment_id: c.comment_id,
        media_id: c.media_id,
        dry_run: isDryRun(env),
      });
    }
  } catch (err) {
    log("error", "consumer.process_failed", { comment_id: c.comment_id, error: String(err) });
    try {
      await setDmStatus(env.DB, c.comment_id, "pending", Date.now(), String(err).slice(0, 500));
    } catch {
      // Row stays `sending`; the reconciler moves it back after 10 minutes.
    }
  }
  msg.ack();
}
