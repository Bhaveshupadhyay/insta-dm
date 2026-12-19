/**
 * Stands in for the `cloudflare:test` module when the test suite runs on Node
 * against Postgres (vitest.node.config.ts). Same exports the tests use: env,
 * createMessageBatch, getQueueResult, createExecutionContext,
 * createScheduledController, applyD1Migrations.
 */
import { readFileSync } from "node:fs";
import { PgBoss } from "pg-boss";
import { afterAll, beforeEach } from "vitest";
import "../../server/polyfills";
import { buildEnv, Ctx } from "../../server/env";
import { createPool } from "../../server/pg";
import { BOSS_SCHEMA } from "../../server/migrate";
import { PgMessage, PgMessageBatch } from "../../server/queues";
import type { Env } from "../../src/types";

export type D1Migration = { name: string; queries: string[] };

/** wrangler.jsonc vars, as the Workers test pool reads them. */
function wranglerVars(): Record<string, string> {
  const text = readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  return JSON.parse(text).vars;
}

/** The bindings vitest.config.ts gives the Workers test pool. */
const TEST_BINDINGS: Record<string, string> = {
  IG_APP_SECRET: "test-app-secret",
  WEBHOOK_VERIFY_TOKEN: "test-verify-token",
  IG_USER_ID: "17840000000000000",
  ADMIN_TOKEN: "test-admin-token",
  LOGIN_APP_ID: "test-login-app",
  LOGIN_APP_SECRET: "test-login-secret",
  LOGIN_CONFIG_ID: "test-login-config",
  SESSION_SECRET: "test-session-secret",
  TOKEN_ENC_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
  DMS_ENABLED: "true",
  LIKES_ENABLED: "true",
  DRY_RUN: "true",
  IG_GRAPH_HOST: "",
  FB_APP_ID: "",
  GEMINI_API_KEY: "",
  TELEGRAM_BOT_TOKEN: "",
  TELEGRAM_CHAT_ID: "",
  SLACK_WEBHOOK_URL: "",
  REEL_FALLBACKS_ENABLED: "",
  SUPADATA_API_KEY: "",
  DOWNLOADER_URL: "",
  DOWNLOADER_TOKEN: "",
  DOWNLOADER_ACCESS_ID: "",
  DOWNLOADER_ACCESS_SECRET: "",
};

function appUrl(): string {
  const url = new URL(process.env.TEST_PG_ADMIN_URL!);
  url.pathname = "/insta_test";
  url.username = "insta_app";
  url.password = process.env.TEST_APP_PASSWORD ?? "devapp";
  return url.toString();
}

// No pool timers: some tests fake setTimeout and run every timer, which would
// otherwise fire the pool's connect and idle timeouts at once.
export const pool = createPool(appUrl(), 5, "insta-dm-test", { idleTimeoutMillis: 0, connectionTimeoutMillis: 0 });
export const boss = new PgBoss({
  connectionString: appUrl(),
  schema: BOSS_SCHEMA,
  max: 2,
  migrate: false,
  createSchema: false,
  supervise: false,
  schedule: false,
  reindex: false,
});
boss.on("error", () => undefined);
await boss.start();

export const env = {
  ...wranglerVars(),
  ...TEST_BINDINGS,
  ...buildEnv(pool, boss, {}),
  TEST_MIGRATIONS: [] as D1Migration[],
} as Env & { TEST_MIGRATIONS: D1Migration[] };

// Workers tests get fresh storage for each test (isolated storage); so do these.
beforeEach(async () => {
  // DELETE, not TRUNCATE: insta_app has no TRUNCATE grant, on purpose.
  for (const t of ["comments", "reels", "dm_recipients", "dead_letters", "threads", "kv", "accounts", "ctas", "audit_log", "daily_usage"]) await pool.query(`DELETE FROM ${t}`);
  await pool.query(`DELETE FROM ${BOSS_SCHEMA}.job`);
});

afterAll(async () => {
  await boss.stop({ graceful: false, close: true }).catch(() => undefined);
  await pool.end().catch(() => undefined);
});

/** Already migrated by global-setup.ts. */
export async function applyD1Migrations() {}

export function createExecutionContext(): ExecutionContext {
  return new Ctx() as unknown as ExecutionContext;
}

export function createScheduledController(opts: { cron?: string; scheduledTime?: number } = {}): ScheduledController {
  return { cron: opts.cron ?? "", scheduledTime: opts.scheduledTime ?? Date.now(), noRetry() {} } as ScheduledController;
}

export function createMessageBatch<T>(
  queue: string,
  messages: { id: string; timestamp: Date | number; attempts: number; body: T }[],
): MessageBatch<T> {
  return new PgMessageBatch(
    queue,
    messages.map((m) => new PgMessage(m.id, new Date(m.timestamp), m.body, m.attempts)),
  ) as unknown as MessageBatch<T>;
}

export async function getQueueResult(batch: MessageBatch, ctx: ExecutionContext) {
  await (ctx as unknown as Ctx).drain();
  const b = batch as unknown as PgMessageBatch;
  return {
    outcome: "ok",
    ackAll: false,
    retryBatch: { retry: false },
    explicitAcks: b.messages.filter((m) => m.explicitAck).map((m) => m.id),
    retryMessages: b.messages
      .filter((m) => m.settled.kind === "retry")
      .map((m) => ({ msgId: m.id, delaySeconds: m.settled.kind === "retry" ? m.settled.delaySeconds : undefined })),
  };
}

export async function waitOnExecutionContext(ctx: ExecutionContext) {
  await (ctx as unknown as Ctx).drain();
}
