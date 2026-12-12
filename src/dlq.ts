import { log } from "./log";
import type { Env } from "./types";

/** comments-dlq / replies-dlq consumer: copy each dead message into D1 and ack. */
export async function handleDeadLetters(batch: MessageBatch<unknown>, env: Env) {
  const now = Date.now();
  for (const msg of batch.messages) {
    try {
      const body = msg.body as { comment_id?: unknown } | null;
      const commentId = typeof body?.comment_id === "string" ? body.comment_id : null;
      await env.DB.prepare(
        "INSERT INTO dead_letters (queue, comment_id, body, attempts, received_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(batch.queue, commentId, JSON.stringify(msg.body), msg.attempts, now)
        .run();
      log("warn", "dlq.stored", { queue: batch.queue, comment_id: commentId });
      msg.ack();
    } catch (err) {
      log("error", "dlq.store_failed", { queue: batch.queue, error: String(err) });
      msg.retry({ delaySeconds: 60 });
    }
  }
}
