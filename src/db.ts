import { commentsOf, REEL_OF } from "./accounts";
import type { Classification } from "./classify";
import type { CommentMessage, CtaRow, DmStatus, Env, ReelRow, ReplyStatus } from "./types";

/** IDs of an account's Reels with automation turned on. */
export async function enabledReelIds(env: Env, igUserId: string): Promise<string[]> {
  const { results } = await env.DB
    .prepare(`SELECT media_id FROM reels WHERE enabled = 1 AND ${REEL_OF}`)
    .bind(env.IG_USER_ID, igUserId)
    .all<{ media_id: string }>();
  return results.map((r) => r.media_id);
}

export async function getReel(db: D1Database, mediaId: string): Promise<ReelRow | null> {
  return db.prepare("SELECT * FROM reels WHERE media_id = ?").bind(mediaId).first<ReelRow>();
}

/** The call to action the creator saved. The AI's own draft (`detected`) doesn't count until then. */
export async function savedCta(db: D1Database, mediaId: string): Promise<CtaRow | null> {
  return db.prepare("SELECT * FROM ctas WHERE media_id = ? AND source <> 'detected'").bind(mediaId).first<CtaRow>();
}

export interface Claim {
  attempts: number;
  /** You approved this comment from review: send the DM without classifying. */
  approved: boolean;
  /**
   * A retaken comment already judged a request, by the Decisions API or an exact keyword (an earlier attempt
   * saved the label, then was held by the budget, a rate limit or a crash):
   * reuse that answer instead of asking again, so a DM Instagram may already
   * have delivered still reaches the already-sent handling.
   */
  decided?: { confidence: number | null; source: "decisions" | "keyword" };
}

/**
 * Claim a comment by moving it to `sending`. Returns the attempt number, or
 * null when someone else has it or it is already finished.
 *
 * - New comment: insert the row (attempt 1).
 * - Row exists and is `pending` (a retry, or a requeue from the reconciler):
 *   take it over with a conditional UPDATE.
 * - Any other state: a duplicate delivery → drop it.
 */
export async function claimComment(
  db: D1Database,
  msg: CommentMessage,
  now: number,
): Promise<Claim | null> {
  const inserted = await db
    .prepare(
      `INSERT INTO comments
         (comment_id, media_id, user_id, username, text, commented_at, parent_id,
          dm_status, attempts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', 1, ?)
       ON CONFLICT(comment_id) DO NOTHING`,
    )
    .bind(msg.comment_id, msg.media_id, msg.user_id, msg.username, msg.text, msg.ts, msg.parent_id ?? null, now)
    .run();
  if (inserted.meta.changes === 1) return { attempts: 1, approved: false };

  const retaken = await db
    .prepare(
      `UPDATE comments SET dm_status = 'sending', attempts = attempts + 1, updated_at = ?
       WHERE comment_id = ? AND dm_status = 'pending'
       RETURNING attempts, label, label_source, confidence`,
    )
    .bind(now, msg.comment_id)
    .first<{ attempts: number; label: string | null; label_source: string | null; confidence: number | null }>();
  if (!retaken) return null;
  const approved = retaken.label_source === "manual" && retaken.label === "wants_link";
  const source = (["decisions", "keyword"] as const).find((s) => s === retaken.label_source);
  const decided = source && retaken.label === "wants_link" ? { confidence: retaken.confidence, source } : undefined;
  return { attempts: retaken.attempts, approved, decided };
}

export async function setDmStatus(
  db: D1Database,
  commentId: string,
  status: DmStatus,
  now: number,
  lastError: string | null = null,
): Promise<void> {
  await db
    .prepare(
      "UPDATE comments SET dm_status = ?, last_error = ?, updated_at = ? WHERE comment_id = ?",
    )
    .bind(status, lastError, now, commentId)
    .run();
}

export async function setLabel(db: D1Database, commentId: string, c: Classification, now: number) {
  await db
    .prepare(
      "UPDATE comments SET label = ?, confidence = ?, label_source = ?, like_score = COALESCE(?, like_score), updated_at = ? WHERE comment_id = ?",
    )
    .bind(c.label, c.confidence, c.source, c.like ?? null, now, commentId)
    .run();
}

/** Mark a DM as sent (or as a dry-run send). dm_sent_at feeds the hourly budget. */
export async function markSent(
  db: D1Database,
  commentId: string,
  status: "sent" | "dry_run",
  now: number,
  note: string | null = null,
) {
  await db
    .prepare(
      "UPDATE comments SET dm_status = ?, dm_sent_at = ?, last_error = ?, updated_at = ? WHERE comment_id = ?",
    )
    .bind(status, now, note, now, commentId)
    .run();
}

/**
 * Reserve the one DM this user gets for this Reel. Returns false when another
 * comment already holds it (a person commenting "link" 3 times gets 1 DM).
 * Returns true when this same comment holds it, e.g. a retry after a crash.
 */
export async function addRecipient(
  db: D1Database,
  mediaId: string,
  userId: string,
  commentId: string,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO dm_recipients (media_id, user_id, comment_id, sent_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(media_id, user_id) DO UPDATE SET sent_at = excluded.sent_at
       WHERE dm_recipients.comment_id = excluded.comment_id`,
    )
    .bind(mediaId, userId, commentId, now)
    .run();
  return res.meta.changes === 1;
}

/** Undo addRecipient, but only the reservation this comment made. */
export async function removeRecipient(db: D1Database, mediaId: string, userId: string, commentId: string) {
  await db
    .prepare("DELETE FROM dm_recipients WHERE media_id = ? AND user_id = ? AND comment_id = ?")
    .bind(mediaId, userId, commentId)
    .run();
}

export async function setReplyStatus(
  db: D1Database,
  commentId: string,
  status: ReplyStatus,
  now: number,
  replyText: string | null = null,
) {
  await db
    .prepare(
      "UPDATE comments SET reply_status = ?, reply_text = COALESCE(?, reply_text), updated_at = ? WHERE comment_id = ?",
    )
    .bind(status, replyText, now, commentId)
    .run();
}

/** The last `n` public replies an account posted (or dry-run posted), newest first. */
export async function recentReplies(env: Env, igUserId: string, n = 20): Promise<string[]> {
  const { results } = await env.DB
    .prepare(
      `SELECT reply_text FROM comments
       WHERE reply_status IN ('sent', 'dry_run') AND reply_text IS NOT NULL AND ${commentsOf(env, igUserId)}
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .bind(igUserId, n)
    .all<{ reply_text: string }>();
  return results.map((r) => r.reply_text);
}

/** Halve a Reel's public reply rate (not below `floor`) after a spam block. Returns the new rate. */
export async function lowerReplyRate(db: D1Database, mediaId: string, floor = 0.1): Promise<number | null> {
  const row = await db
    .prepare(
      // CASE, not MAX(a, b): Postgres spells two-argument max GREATEST, SQLite MAX.
      "UPDATE reels SET public_reply_rate = CASE WHEN public_reply_rate * 0.5 < ? THEN ? ELSE public_reply_rate * 0.5 END WHERE media_id = ? RETURNING public_reply_rate",
    )
    .bind(floor, floor, mediaId)
    .first<{ public_reply_rate: number }>();
  return row?.public_reply_rate ?? null;
}

/** Which of these comment IDs are already in D1. */
export async function knownCommentIds(db: D1Database, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { results } = await db
    .prepare(`SELECT comment_id FROM comments WHERE comment_id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<{ comment_id: string }>();
  return new Set(results.map((r) => r.comment_id));
}
