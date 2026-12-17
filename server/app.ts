/**
 * The api and worker processes, as functions so tests can start them too.
 * Both call the Worker's own entry points (src/index.ts): fetch, queue and
 * scheduled.
 */
import { serve, type ServerType } from "@hono/node-server";
import type { PgBoss } from "pg-boss";
import worker from "../src/index";
import { log } from "../src/log";
import type { Env } from "../src/types";
import { Ctx } from "./env";
import type { PgKV } from "./kv";
import { CRON_QUEUE, CRONS, startConsumers, type PgMessageBatch } from "./queues";

export function startApi(env: Env, port: number): { server: ServerType; ctx: Ctx; ready: Promise<number> } {
  const ctx = new Ctx();
  let resolve!: (port: number) => void;
  const ready = new Promise<number>((r) => (resolve = r));
  const server = serve(
    {
      fetch: (req) => worker.fetch!(req as Request<unknown, IncomingRequestCfProperties>, env, ctx as unknown as ExecutionContext),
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
