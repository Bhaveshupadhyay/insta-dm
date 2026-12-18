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
  /** False before the own account is connected and after it is disconnected. */
  connected: boolean;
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
  if (!row) return { connected: false, paused: await pauseKept(env), dmPerHour: null, voice: null };
  return { connected: true, paused: row.paused_at !== null, dmPerHour: row.dm_per_hour, voice: parseVoice(row.voice) };
}

/**
 * SQL: who paused the server's own account, if it was disconnected while paused and
 * nobody resumed since; else NULL. It goes on answering comments without its accounts
 * row, so its last "disconnected" record holds the pause. The last one has the highest
 * id, given while its batch holds the account's lock. Its detail is unique (recordDisconnect)
 * and a resume repeats it, so a late resume can't end a newer pause. Binds IG_USER_ID.
 */
const KEPT_PAUSE = `(SELECT CASE
    WHEN d.detail IS NULL
      OR EXISTS (SELECT 1 FROM audit_log r WHERE r.ig_user_id = d.ig_user_id AND r.action = 'resume' AND r.detail = d.detail) THEN NULL
    WHEN d.detail LIKE '"operator%' THEN 'operator'
    ELSE 'creator' END
  FROM audit_log d WHERE d.ig_user_id = ? AND d.action = 'disconnected' ORDER BY d.id DESC LIMIT 1)`;

async function pauseKept(env: Env): Promise<boolean> {
  const by = await env.DB.prepare(`SELECT ${KEPT_PAUSE} AS paused_by`).bind(env.IG_USER_ID).first<string | null>("paused_by");
  return by !== null;
}

/** The operator resumes the own account while it is disconnected: nobody else can. */
export async function endKeptPause(env: Env): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO audit_log (ig_user_id, actor, action, detail, at)
     SELECT ig_user_id, 'operator', 'resume', detail, CAST(? AS BIGINT) FROM audit_log
     WHERE id = (SELECT MAX(id) FROM audit_log WHERE ig_user_id = ? AND action = 'disconnected')
       AND ${KEPT_PAUSE} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE ig_user_id = ?)`,
  )
    .bind(Date.now(), env.IG_USER_ID, env.IG_USER_ID, env.IG_USER_ID)
    .run();
}

/** Puts a kept pause back on the own account, in one batch with its new connection. */
export const restorePause = (env: Env, connectedAt: number) =>
  env.DB.prepare(
    `UPDATE accounts SET paused_at = ?, paused_by = ${KEPT_PAUSE}
     WHERE ig_user_id = ? AND connected_at = ? AND paused_at IS NULL AND ${KEPT_PAUSE} IS NOT NULL`,
  ).bind(Date.now(), env.IG_USER_ID, env.IG_USER_ID, connectedAt, env.IG_USER_ID);

type Connection = { ig_user_id: string; connected_at: number };
/** SQL: this very connection, not a later one of the same account. Binds connectionKey. */
const CONNECTION = "ig_user_id = ? AND connected_at = ?";
const connectionKey = (c: Connection) => [c.ig_user_id, c.connected_at] as const;

/**
 * Removes connections with their data, as one batch. One that was replaced
 * meanwhile (disconnected and connected again) is left alone.
 */
export function removeConnections(env: Env, connections: Connection[]): D1PreparedStatement[] {
  const forEach = (make: (c: Connection) => D1PreparedStatement[]) => connections.flatMap(make);
  return [
    // First lock the rows (Postgres): an import or a pause ends before this, or finds no account after it.
    ...forEach((c) => [env.DB.prepare(`UPDATE accounts SET updated_at = updated_at WHERE ${CONNECTION}`).bind(...connectionKey(c))]),
    ...forEach((c) => (isOwnAccount(env, c.ig_user_id) ? [recordDisconnect(env, c)] : deleteAccountData(env, c))),
    ...forEach((c) => [env.DB.prepare(`DELETE FROM accounts WHERE ${CONNECTION}`).bind(...connectionKey(c))]),
  ];
}

/** The own account's Reels and comments stay; its pause goes into the record, as "<who>:<unique id>" (KEPT_PAUSE). */
const recordDisconnect = (env: Env, c: Connection) =>
  env.DB.prepare(
    `INSERT INTO audit_log (ig_user_id, actor, action, detail, at)
     SELECT ig_user_id, 'creator', 'disconnected',
       CASE WHEN paused_at IS NULL THEN NULL ELSE '"' || COALESCE(paused_by, 'creator') || ':' || CAST(? AS TEXT) || '"' END, CAST(? AS BIGINT)
     FROM accounts WHERE ${CONNECTION}`,
  ).bind(crypto.randomUUID(), Date.now(), ...connectionKey(c));

export function audit(env: Env, igUserId: string, actor: "creator" | "operator", action: string, detail?: unknown): D1PreparedStatement {
  return env.DB.prepare("INSERT INTO audit_log (ig_user_id, actor, action, detail, at) VALUES (?, ?, ?, ?, ?)").bind(
    igUserId,
    actor,
    action,
    detail === undefined ? null : JSON.stringify(detail),
    Date.now(),
  );
}

/** Everything stored for a connected account except its accounts row. */
function deleteAccountData(env: Env, c: Connection): D1PreparedStatement[] {
  const still = `EXISTS (SELECT 1 FROM accounts WHERE ${CONNECTION})`;
  const remove = (from: string) => env.DB.prepare(`DELETE FROM ${from} AND ${still}`).bind(c.ig_user_id, ...connectionKey(c));
  return [
    ...["comments", "dm_recipients", "threads", "ctas"].map((t) => remove(`${t} WHERE media_id IN (SELECT media_id FROM reels WHERE ig_user_id = ?)`)),
    remove("reels WHERE ig_user_id = ?"),
    remove("audit_log WHERE ig_user_id = ?"),
  ];
}
