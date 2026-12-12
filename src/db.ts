import type { CommentMessage, DmStatus, ReelRow } from "./types";

/** IDs of Reels with automation turned on. */
export async function enabledReelIds(db: D1Database): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT media_id FROM reels WHERE enabled = 1")
    .all<{ media_id: string }>();
  return results.map((r) => r.media_id);
}

export async function getReel(db: D1Database, mediaId: string): Promise<ReelRow | null> {
  return db.prepare("SELECT * FROM reels WHERE media_id = ?").bind(mediaId).first<ReelRow>();
}

/**
 * Claim a comment: insert its row in state `sending`. Returns false when the
 * row already exists, which means another delivery of the same comment got
 * there first and this one must be dropped.
 */
export async function claimComment(
  db: D1Database,
  msg: CommentMessage,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO comments
         (comment_id, media_id, user_id, username, text, commented_at,
          dm_status, attempts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'sending', 1, ?)
       ON CONFLICT(comment_id) DO NOTHING`,
    )
    .bind(msg.comment_id, msg.media_id, msg.user_id, msg.username, msg.text, msg.ts, now)
    .run();
  return res.meta.changes === 1;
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
