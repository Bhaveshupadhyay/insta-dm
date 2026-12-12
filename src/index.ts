import { handleAdmin } from "./admin";
import { handleComments } from "./consumer";
import { runCron } from "./cron";
import { handleDeadLetters } from "./dlq";
import { log } from "./log";
import { handleReplies } from "./replies";
import type { CommentMessage, Env, ReplyMessage } from "./types";
import { handleEvent, handleVerify } from "./webhook";

export default {
  async fetch(request, env, _ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/webhook") {
      if (request.method === "GET") return handleVerify(url, env);
      if (request.method === "POST") return handleEvent(request, env);
      return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } });
    }
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return handleAdmin(request, env);
    if (url.pathname === "/health") return new Response("ok");
    return new Response("not found", { status: 404 });
  },

  async queue(batch, env, _ctx): Promise<void> {
    switch (batch.queue) {
      case "comments-in":
        return handleComments(batch as MessageBatch<CommentMessage>, env);
      case "public-replies":
        return handleReplies(batch as MessageBatch<ReplyMessage>, env);
      case "comments-dlq":
      case "replies-dlq":
        return handleDeadLetters(batch, env);
      default:
        log("error", "queue.unknown", { queue: batch.queue });
        batch.retryAll();
    }
  },

  async scheduled(controller, env, _ctx): Promise<void> {
    await runCron(controller.cron, env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env, CommentMessage | ReplyMessage>;
