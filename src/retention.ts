/**
 * What the privacy policy promises (src/legal.ts, "How long we keep it"): comment
 * text and who wrote it go after 90 days. The row stays without them, so counts
 * stay right and a late webhook can't bring the comment back.
 *
 * dm_recipients is kept while the account is connected: without it a person could
 * get a Reel's DM twice.
 */
import { log } from "./log";
import type { Env } from "./types";

export const KEEP_COMMENTS_DAYS = 90;
const DAY = 24 * 60 * 60 * 1000;
const BATCH = 1000;
/** Per night. What is left goes the next one. */
const MAX_BATCHES = 500;

/** Its text and author are gone. A real commenter always has an ID. */
export const isErased = (c: { user_id: string }) => c.user_id === "";

export async function eraseOldComments(env: Env, now: number): Promise<{ comments: number; threads: number; dead_letters: number }> {
  const before = now - KEEP_COMMENTS_DAYS * DAY;
  // Small batches: no long lock on a table the webhook writes to all day.
  let comments = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { meta } = await env.DB.prepare(
      `UPDATE comments SET user_id = '', username = NULL, text = NULL, reply_text = NULL
       WHERE comment_id IN (SELECT comment_id FROM comments WHERE commented_at < ? AND user_id <> '' LIMIT ${BATCH})`,
    )
      .bind(before)
      .run();
    comments += meta.changes;
    if (meta.changes < BATCH) break;
  }
  // A summary retells its thread's comments. An active thread gets a new one when it needs it.
  const threads = await env.DB.prepare(
    `DELETE FROM threads WHERE updated_at < ?
       OR EXISTS (SELECT 1 FROM comments c WHERE c.comment_id = threads.root_comment_id AND c.commented_at < ?)`,
  )
    .bind(before, before)
    .run();
  const dead = await env.DB.prepare("DELETE FROM dead_letters WHERE received_at < ?").bind(before).run();
  const erased = { comments, threads: threads.meta.changes, dead_letters: dead.meta.changes };
  log("info", "retention.erased", erased);
  return erased;
}
