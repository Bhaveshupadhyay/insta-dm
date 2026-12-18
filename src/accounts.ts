/**
 * Whose data is whose, and what a creator set for their account.
 *
 * A Reel with no owner (ig_user_id NULL) belongs to the server's own account,
 * IG_USER_ID. Comments are still answered for that account only: the webhook,
 * the consumer and the sweep skip Reels of any other owner until phase 2 gives
 * each account its own token and limits there (docs/PRODUCT_PLAN.md, 4.2–4.4).
 */
import type { Env, ReelRow } from "./types";
import { parseVoice, type Voice } from "./voice";

/** SQL: the Reel belongs to the server's own account. Binds IG_USER_ID. */
export const OWN_REEL = "(ig_user_id IS NULL OR ig_user_id = ?)";
/** SQL: the Reel belongs to an account. Binds IG_USER_ID, then the account. */
export const REEL_OF = "COALESCE(ig_user_id, ?) = ?";

export const isOwnAccount = (env: Env, igUserId: string) => igUserId === env.IG_USER_ID;
export const isOwnReel = (env: Env, reel: Pick<ReelRow, "ig_user_id">) => !reel.ig_user_id || isOwnAccount(env, reel.ig_user_id);

/** Env for API calls made as a connected account: its ID, and the host and version its login used. */
export const envFor = (env: Env, igUserId: string): Env =>
  isOwnAccount(env, igUserId) ? env : { ...env, IG_USER_ID: igUserId, IG_GRAPH_HOST: "graph.facebook.com", IG_API_VERSION: env.FB_API_VERSION ?? "v27.0" };

/** The token of a connected account; null once it is disconnected. */
export async function accountToken(env: Env, igUserId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT access_token FROM accounts WHERE ig_user_id = ?").bind(igUserId).first<{ access_token: string }>();
  return row?.access_token ?? null;
}

export interface OwnSettings {
  /** Paused from the dashboard. The kill switch (KV key "paused") is separate, and stops everything. */
  paused: boolean;
  dmPerHour: number | null;
  voice: Voice | null;
}

/** What was set in the dashboard for the account this server answers comments for. */
export async function ownSettings(env: Env): Promise<OwnSettings> {
  const row = await env.DB.prepare("SELECT paused_at, dm_per_hour, voice FROM accounts WHERE ig_user_id = ?")
    .bind(env.IG_USER_ID)
    .first<{ paused_at: number | null; dm_per_hour: number | null; voice: string | null }>();
  return { paused: row?.paused_at != null, dmPerHour: row?.dm_per_hour ?? null, voice: parseVoice(row?.voice) };
}

export function audit(env: Env, igUserId: string, actor: "creator" | "operator", action: string, detail?: unknown): D1PreparedStatement {
  return env.DB.prepare("INSERT INTO audit_log (ig_user_id, actor, action, detail, at) VALUES (?, ?, ?, ?, ?)").bind(
    igUserId,
    actor,
    action,
    detail === undefined ? null : JSON.stringify(detail),
    Date.now(),
  );
}

/**
 * Everything stored for a connected account except its accounts row. Nothing for
 * the server's own account: its Reels run without a connection.
 */
export function deleteAccountData(env: Env, igUserId: string): D1PreparedStatement[] {
  if (isOwnAccount(env, igUserId)) return [];
  const reels = "media_id IN (SELECT media_id FROM reels WHERE ig_user_id = ?)";
  return [
    ...["comments", "dm_recipients", "threads", "ctas"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE ${reels}`).bind(igUserId)),
    env.DB.prepare("DELETE FROM reels WHERE ig_user_id = ?").bind(igUserId),
    env.DB.prepare("DELETE FROM audit_log WHERE ig_user_id = ?").bind(igUserId),
  ];
}
