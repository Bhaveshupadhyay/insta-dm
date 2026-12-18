/**
 * Builds the Env that src/ expects from process.env and the Postgres-backed
 * bindings. Defaults match wrangler.jsonc's vars, except DRY_RUN: unset means
 * dry run, so a fresh VPS never posts or DMs until you say so.
 */
import type { PgBoss } from "pg-boss";
import type pg from "pg";
import type { Env } from "../src/types";
import { d1, tenantD1 } from "./d1";
import { kv } from "./kv";
import { queue } from "./queues";

export const VAR_DEFAULTS: Record<string, string> = {
  DRY_RUN: "true",
  DMS_ENABLED: "false",
  LIKES_ENABLED: "false",
  REEL_FALLBACKS_ENABLED: "false",
  FB_API_VERSION: "v27.0",
  IG_GRAPH_HOST: "graph.facebook.com",
  FB_APP_ID: "2220175388567330",
  DM_PER_HOUR: "600",
  IG_API_VERSION: "v24.0",
  GEMMA_MODEL: "gemma-4-26b-a4b-it",
  IG_USERNAME: "justmoodbites",
  REPLY_BACKUP_MODELS: "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest",
  GEMINI_VIDEO_MODEL: "gemini-flash-latest",
};

/** Every string var and secret src/ reads (see src/types.ts). */
const KEYS = [
  ...Object.keys(VAR_DEFAULTS),
  "MAX_THREAD_REPLIES",
  "FB_APP_SECRET",
  "IG_APP_SECRET",
  "WEBHOOK_VERIFY_TOKEN",
  "IG_USER_ID",
  "GEMINI_API_KEY",
  "SUPADATA_API_KEY",
  "DOWNLOADER_URL",
  "DOWNLOADER_TOKEN",
  "DOWNLOADER_ACCESS_ID",
  "DOWNLOADER_ACCESS_SECRET",
  "SLACK_WEBHOOK_URL",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "ADMIN_TOKEN",
  "LOGIN_APP_ID",
  "LOGIN_APP_SECRET",
  "LOGIN_CONFIG_ID",
  "SESSION_SECRET",
  "TOKEN_ENC_KEY",
];

const REQUIRED = ["IG_APP_SECRET", "WEBHOOK_VERIFY_TOKEN", "IG_USER_ID"];

export function readVars(source: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const missing = REQUIRED.filter((k) => !source[k]);
  if (missing.length) throw new Error(`missing required environment variables: ${missing.join(", ")}`);
  const vars: Record<string, string | undefined> = {};
  for (const k of KEYS) {
    const v = source[k];
    // An empty value means "not set", as an unset Worker secret would be.
    vars[k] = v === undefined || v === "" ? VAR_DEFAULTS[k] : v;
  }
  return vars;
}

export function buildEnv(pool: pg.Pool, boss: PgBoss, vars = readVars()): Env {
  return {
    ...vars,
    DB: d1(pool),
    // Read when it is called: the tests fill in IG_USER_ID after this.
    tenantDb(this: Env, accountId: string) {
      return tenantD1(pool, { accountId, ownAccountId: this.IG_USER_ID });
    },
    TOKENS: kv(pool),
    COMMENTS_Q: queue(boss, "comments-in"),
    REPLIES_Q: queue(boss, "public-replies"),
    ANALYZE_Q: queue(boss, "analyze-reel"),
  } as Env;
}

/** A Worker ExecutionContext: waitUntil promises are tracked and awaited on shutdown. */
export class Ctx {
  private readonly pending = new Set<Promise<unknown>>();
  readonly props = {};
  waitUntil(p: Promise<unknown>) {
    const tracked = p
      .catch((err) => console.error(JSON.stringify({ level: "error", event: "ctx.wait_until_failed", error: String(err) })))
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }
  passThroughOnException() {}
  async drain() {
    await Promise.allSettled([...this.pending]);
  }
}
