import { commentsOf, isOwnAccount, loadAccount } from "./accounts";
import type { Env } from "./types";

export const HOUR_MS = 60 * 60 * 1000;
/** A connected account's default (docs/PRODUCT_PLAN.md, 4.4). */
export const DEFAULT_DM_PER_HOUR = 200;
/** Each account has its own flag. */
const usageHighKey = (env: Env, id: string) => (isOwnAccount(env, id) ? "ig_usage_high" : `ig_usage_high:${id}`);
const USAGE_HIGH_PCT = 80;
const USAGE_HIGH_TTL_S = 15 * 60;

/** The most DMs per hour any one account can send here. */
export function serverDmLimit(env: Env): number {
  const n = Number.parseInt(env.DM_PER_HOUR, 10);
  return Number.isNaN(n) ? 600 : Math.max(0, n); // "0" stops all DMs
}

/** An account's hourly limit: what was set in the dashboard, else its default, never above the server's. */
export function dmLimit(env: Env, igUserId: string, set: number | null): number {
  const max = serverDmLimit(env);
  return Math.min(max, set ?? (isOwnAccount(env, igUserId) ? max : DEFAULT_DM_PER_HOUR));
}

/**
 * An account's rolling-hour DM budget; other accounts' DMs don't count. Safe without locks because the comments-in
 * consumer runs with max_concurrency = 1. Dry-run sends set dm_sent_at too,
 * so a dry run exercises the same cap.
 */
export async function dmBudgetLeft(env: Env, now: number, igUserId = env.IG_USER_ID): Promise<number> {
  const acct = await loadAccount(env, igUserId);
  if (!acct) return 0;
  const limit = dmLimit(env, igUserId, acct.dmPerHour);
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM comments WHERE dm_sent_at > ? AND ${commentsOf(env, igUserId)}`)
    .bind(now - HOUR_MS, igUserId)
    .first<{ n: number }>();
  return limit - (row?.n ?? 0);
}

/** Remember for 15 minutes that Meta reported usage above 80% for this account. */
export async function noteUsage(env: Env, igUserId: string, usagePct: number | undefined): Promise<void> {
  if (usagePct !== undefined && usagePct >= USAGE_HIGH_PCT) {
    await env.TOKENS.put(usageHighKey(env, igUserId), String(usagePct), { expirationTtl: USAGE_HIGH_TTL_S });
  }
}

/** Retry delay when the budget is used up: 5 min, doubled while Meta's usage is high. */
export async function budgetRetryDelay(env: Env, igUserId: string): Promise<number> {
  const high = await env.TOKENS.get(usageHighKey(env, igUserId));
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
