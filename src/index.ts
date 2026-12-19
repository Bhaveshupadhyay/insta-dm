import { handleAdmin } from "./admin";
import { notify } from "./alerts";
import { handleApp } from "./app-shell";
import { handleAnalyze } from "./analyze";
import { handleComments } from "./consumer";
import { handleLegal } from "./legal";
import { runCron } from "./cron";
import { handleDashboard } from "./dashboard";
import { handleDeadLetters } from "./dlq";
import { log } from "./log";
import { handleOnboarding, isOnboardingPath } from "./onboarding";
import { handleReplies } from "./replies";
import type { AnalyzeMessage, CommentMessage, Env, ReplyMessage } from "./types";
import { handleEvent, handleVerify } from "./webhook";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      if (env.SHADOW_WEBHOOK_URL && request.method === "POST" && new URL(request.url).pathname === "/webhook") {
        ctx.waitUntil(forwardToShadow(request.clone(), env.SHADOW_WEBHOOK_URL));
      }
      return await route(asVisited(request, env), env);
    } catch (err) {
      ctx.waitUntil(crashed(env, "fetch", err, { path: new URL(request.url).pathname }));
      return new Response("internal error", { status: 500 });
    }
  },

  async queue(batch, env, _ctx): Promise<void> {
    try {
      await routeQueue(batch, env);
    } catch (err) {
      await crashed(env, `queue ${batch.queue}`, err, { queue: batch.queue, messages: batch.messages.length });
      throw err;
    }
  },

  async scheduled(controller, env, _ctx): Promise<void> {
    try {
      await runCron(controller.cron, env, controller.scheduledTime);
    } catch (err) {
      await crashed(env, `cron "${controller.cron}"`, err, { cron: controller.cron });
      throw err;
    }
  },
} satisfies ExportedHandler<Env, CommentMessage | ReplyMessage | AnalyzeMessage>;

/**
 * Shadow run (phase 1 of docs/PRODUCT_PLAN.md): send the same signed webhook,
 * byte for byte, to the VPS, which checks the signature itself. Never delays or
 * fails Meta's delivery here.
 */
async function forwardToShadow(request: Request, url: string) {
  try {
    const res = await fetch(url, {
      method: "POST",
      body: await request.arrayBuffer(),
      headers: {
        "content-type": request.headers.get("content-type") ?? "application/json",
        "x-hub-signature-256": request.headers.get("x-hub-signature-256") ?? "",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) log("warn", "shadow.forward_failed", { status: res.status });
  } catch (err) {
    log("warn", "shadow.forward_failed", { error: String(err) });
  }
}

/** An exception escaped a handler: alert (at most once per 15 min per handler). */
function crashed(env: Env, where: string, err: unknown, fields: Record<string, unknown>) {
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return notify(
    env,
    "worker.crashed",
    `Unhandled error in ${where}: ${detail}`.slice(0, 1000),
    {
      ...fields,
      error: detail,
      stack: err instanceof Error ? err.stack : undefined,
    },
    { cooldownS: 15 * 60, throttleKey: `worker.crashed:${where}` },
  );
}

/**
 * The URL the visitor used. The proxy in front of insta.makable.tech calls us on
 * workers.dev; Meta only accepts the login URL registered with it, and the same-origin
 * check compares with the address in the browser.
 */
function asVisited(request: Request, env: Env): Request {
  const url = new URL(request.url);
  if (!env.PUBLIC_ORIGIN || !url.hostname.endsWith(".workers.dev")) return request;
  // Set one by one: as a relative URL, a path like //evil.test would name another host.
  const visited = new URL(env.PUBLIC_ORIGIN);
  visited.pathname = url.pathname;
  visited.search = url.search;
  return new Request(visited, request);
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/webhook") {
    if (request.method === "GET") return handleVerify(url, env);
    if (request.method === "POST") return handleEvent(request, env);
    return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  }
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return handleAdmin(request, env);
  if (url.pathname.startsWith("/api/")) return handleDashboard(request, env);
  if (url.pathname === "/app" || url.pathname.startsWith("/app/")) return handleApp(request, env);
  if (url.pathname === "/health") return new Response("ok");
  if (isOnboardingPath(url.pathname)) return handleOnboarding(request, env);
  if (request.method === "GET") {
    const legal = handleLegal(url.pathname);
    if (legal) return legal;
  }
  return new Response("not found", { status: 404 });
}

async function routeQueue(batch: MessageBatch, env: Env): Promise<void> {
  switch (batch.queue) {
    case "comments-in":
      return handleComments(batch as MessageBatch<CommentMessage>, env);
    case "public-replies":
      return handleReplies(batch as MessageBatch<ReplyMessage>, env);
    case "analyze-reel":
      return handleAnalyze(batch as MessageBatch<AnalyzeMessage>, env);
    case "comments-dlq":
    case "replies-dlq":
      return handleDeadLetters(batch, env);
    default:
      log("error", "queue.unknown", { queue: batch.queue });
      batch.retryAll();
  }
}
