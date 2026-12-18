import { ownSettings } from "./accounts";
import type { Env } from "./types";

export const HOUR_MS = 60 * 60 * 1000;
const USAGE_HIGH_KEY = "ig_usage_high";
const USAGE_HIGH_PCT = 80;
const USAGE_HIGH_TTL_S = 15 * 60;

/**
 * Rolling-hour DM budget. Safe without locks because the comments-in
 * consumer runs with max_concurrency = 1. Dry-run sends set dm_sent_at too,
 * so a dry run exercises the same cap. The cap set in the dashboard can only
 * lower the server's.
 */
export async function dmBudgetLeft(env: Env, now: number): Promise<number> {
  const parsed = Number.parseInt(env.DM_PER_HOUR, 10);
  const serverLimit = Number.isNaN(parsed) ? 600 : Math.max(0, parsed); // "0" stops all DMs
  const limit = Math.min(serverLimit, (await ownSettings(env)).dmPerHour ?? serverLimit);
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE dm_sent_at > ?")
    .bind(now - HOUR_MS)
    .first<{ n: number }>();
  return limit - (row?.n ?? 0);
}

/** Remember for 15 minutes that Meta reported usage above 80%. */
export async function noteUsage(env: Env, usagePct: number | undefined): Promise<void> {
  if (usagePct !== undefined && usagePct >= USAGE_HIGH_PCT) {
    await env.TOKENS.put(USAGE_HIGH_KEY, String(usagePct), { expirationTtl: USAGE_HIGH_TTL_S });
  }
}

/** Retry delay when the budget is used up: 5 min, doubled while Meta's usage is high. */
export async function budgetRetryDelay(env: Env): Promise<number> {
  const high = await env.TOKENS.get(USAGE_HIGH_KEY);
  return high ? 600 : 300;
}

/** 5–15 min plus jitter, for Meta rate-limit errors. */
export function rateLimitDelay(): number {
  return 300 + Math.floor(Math.random() * 600);
}

/** Exponential backoff with jitter for 5xx/timeouts: 30s, 60s, 120s … capped at 15 min. */
export function backoffDelay(attempts: number): number {
  const base = Math.min(900, 30 * 2 ** Math.max(0, attempts - 1));
  return base + Math.floor(Math.random() * 30);
}
