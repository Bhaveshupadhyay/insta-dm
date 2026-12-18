/**
 * insta-dm on Node + Postgres (phase 1 of docs/PRODUCT_PLAN.md).
 *
 *   node dist/main.js migrate   schema, pg-boss, grants (as insta_migrator)
 *   node dist/main.js api       webhook, /admin/*, /health on PORT
 *   node dist/main.js worker    queue consumers + cron
 *   node dist/main.js kv-put <key>   store a value read from stdin (e.g. ig_token)
 *   node dist/main.js requeue-replies   a VPS job for every reply left `queued` (cutover)
 *
 * The api and worker call the same entry points as the Worker (src/index.ts):
 * fetch, queue and scheduled, with Postgres-backed bindings.
 */
import "./polyfills";
import { PgBoss } from "pg-boss";
import { log } from "../src/log";
import { requeueQueuedReplies, startApi, startWorker } from "./app";
import { assets } from "./assets";
import { buildEnv } from "./env";
import { PgKV } from "./kv";
import { migrate, BOSS_SCHEMA } from "./migrate";
import { createPool } from "./pg";
import { EXPIRE_SECONDS } from "./queues";

const url = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

const int = (name: string, def: number) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : def;
};

async function startBoss(connectionString: string, max: number, opts: { supervise: boolean; schedule: boolean }) {
  const boss = new PgBoss({
    connectionString,
    schema: BOSS_SCHEMA,
    max,
    migrate: false,
    createSchema: false,
    supervise: opts.supervise,
    schedule: opts.schedule,
    // insta_app doesn't own the job indexes; REINDEX is the migrator's job.
    reindex: false,
    application_name: `insta-dm-${process.argv[2]}`,
  });
  boss.on("error", (err) => log("error", "pgboss.error", { error: String(err) }));
  await boss.start();
  return boss;
}

function onShutdown(fn: () => Promise<void>) {
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      log("info", "shutdown", { signal: sig });
      fn()
        .catch((err) => log("error", "shutdown.failed", { error: String(err) }))
        .finally(() => process.exit(0));
    });
  }
}

async function api() {
  const db = url("DATABASE_URL");
  const pool = createPool(db, int("PG_POOL_MAX", 10), "insta-dm-api");
  // The api only sends jobs: no supervision, no cron.
  const boss = await startBoss(db, 2, { supervise: false, schedule: false });
  const { server, ctx } = startApi({ ...buildEnv(pool, boss), ASSETS: assets(process.env.WEB_DIR ?? "dist/web") }, int("PORT", 8787));
  onShutdown(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await ctx.drain();
    await boss.stop({ graceful: true, timeout: 10_000 });
    await pool.end();
  });
}

async function runWorker() {
  const db = url("DATABASE_URL");
  const pool = createPool(db, int("PG_POOL_MAX", 10), "insta-dm-worker");
  const boss = await startBoss(db, 5, { supervise: true, schedule: true });
  await startWorker(buildEnv(pool, boss), boss, new PgKV(pool));
  log("info", "worker.started", { expire_s: EXPIRE_SECONDS });
  onShutdown(async () => {
    // Lets the current batch finish; anything unfinished expires and is retried.
    await boss.stop({ graceful: true, timeout: 60_000 });
    await pool.end();
  });
}

async function kvPut(key: string | undefined) {
  if (!key) throw new Error("usage: kv-put <key>  (value on stdin)");
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const value = Buffer.concat(chunks).toString("utf8").trim();
  if (!value) throw new Error("no value on stdin");
  const pool = createPool(url("DATABASE_URL"), 1, "insta-dm-cli");
  await new PgKV(pool).put(key, value);
  await pool.end();
  log("info", "kv.put", { key, bytes: value.length });
}

/** Only sends jobs: no consumers start, so the worker can stay stopped. */
async function requeueReplies() {
  const db = url("DATABASE_URL");
  const pool = createPool(db, 2, "insta-dm-cli");
  const boss = await startBoss(db, 2, { supervise: false, schedule: false });
  try {
    await requeueQueuedReplies(buildEnv(pool, boss));
  } finally {
    await boss.stop({ graceful: true, timeout: 10_000 });
    await pool.end();
  }
}

const commands: Record<string, () => Promise<unknown>> = {
  migrate: () => migrate({ url: url("MIGRATOR_DATABASE_URL"), dir: process.env.MIGRATIONS_DIR ?? "server/migrations" }),
  api,
  worker: runWorker,
  "kv-put": () => kvPut(process.argv[3]),
  "requeue-replies": requeueReplies,
};

const cmd = commands[process.argv[2] ?? ""];
if (!cmd) {
  console.error(`usage: main.js ${Object.keys(commands).join("|")}`);
  process.exit(2);
}
cmd().catch((err) => {
  log("error", "fatal", { command: process.argv[2], error: String(err), stack: err instanceof Error ? err.stack : undefined });
  process.exit(1);
});
