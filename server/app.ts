/**
 * The api and worker processes, as functions so tests can start them too.
 * Both call the Worker's own entry points (src/index.ts): fetch, queue and
 * scheduled.
 */
import { serve, type ServerType } from "@hono/node-server";
import type { PgBoss } from "pg-boss";
import worker from "../src/index";
import { log } from "../src/log";
import { replyDelaySeconds } from "../src/replies";
import type { Env } from "../src/types";
import { Ctx } from "./env";
import type { PgKV } from "./kv";
import { CRON_QUEUE, CRONS, startConsumers, type PgMessageBatch } from "./queues";

/**
 * Caddy ends HTTPS in front of the api (deploy/Caddyfile), so Node sees plain
 * http. Give the app the URL the visitor used: the login callback URL and the
 * same-origin check are built from it.
 */
function asVisited(req: Request): Request {
  if (req.headers.get("x-forwarded-proto") !== "https") return req;
  return new Request(req.url.replace(/^http:/, "https:"), req);
}

export function startApi(env: Env, port: number): { server: ServerType; ctx: Ctx; ready: Promise<number> } {
  const ctx = new Ctx();
  let resolve!: (port: number) => void;
  const ready = new Promise<number>((r) => (resolve = r));
  const server = serve(
    {
      fetch: (req) => worker.fetch!(asVisited(req) as Request<unknown, IncomingRequestCfProperties>, env, ctx as unknown as ExecutionContext),
      port,
    },
    (info) => {
      log("info", "api.listening", { port: info.port });
      resolve(info.port);
    },
  );
  return { server, ctx, ready };
}

/** One batch through the Worker's queue handler; waitUntil work finishes before the jobs complete. */
export async function runBatch(env: Env, batch: PgMessageBatch) {
  const ctx = new Ctx();
  try {
    await worker.queue!(batch as unknown as Parameters<NonNullable<typeof worker.queue>>[0], env, ctx as unknown as ExecutionContext);
  } finally {
    await ctx.drain();
  }
}

export async function runCronJob(env: Env, cron: string, kv?: PgKV) {
  const ctx = new Ctx();
  const controller = { cron, scheduledTime: Date.now(), noRetry() {} };
  try {
    await worker.scheduled!(controller as ScheduledController, env, ctx as unknown as ExecutionContext);
  } catch {
    // src/index.ts already alerted; a missed run is covered by the next one.
  } finally {
    await ctx.drain();
  }
  // KV expired keys on Cloudflare vanish by themselves; here the reconciler sweeps them.
  if (kv && cron === CRONS[0].cron) await kv.purgeExpired().catch(() => undefined);
}

export async function startWorker(env: Env, boss: PgBoss, kv?: PgKV, opts: { cron?: boolean } = {}) {
  const ids = await startConsumers(boss, (batch) => runBatch(env, batch));
  if (opts.cron !== false) {
    const id = await boss.work<{ cron: string }>(CRON_QUEUE, { batchSize: 1, pollingIntervalSeconds: 10, localConcurrency: 1 }, async ([job]) => {
      await runCronJob(env, job.data.cron, kv);
    });
    ids.push({ name: CRON_QUEUE, id });
  }
  return ids;
}

/**
 * Cutover (docs/VPS_RUNBOOK.md, section 7): a reply the Worker had queued is
 * imported as `reply_status = 'queued'`, but its message stays in the Worker's
 * paused queue. Give every such row a VPS job. The replies consumer posts only
 * while the row is still `queued` and claims it atomically, so a row that
 * already has a job still gets one reply.
 */
export async function requeueQueuedReplies(env: Env): Promise<number> {
  const { results } = await env.DB.prepare("SELECT comment_id FROM comments WHERE reply_status = 'queued' ORDER BY updated_at")
    .all<{ comment_id: string }>();
  if (results.length) {
    await env.REPLIES_Q.sendBatch(results.map((r) => ({ body: { comment_id: r.comment_id }, delaySeconds: replyDelaySeconds() })));
  }
  log("info", "replies.requeued", { count: results.length });
  return results.length;
}
