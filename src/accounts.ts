/**
 * Whose data is whose, and what each account works with: its token, name,
 * settings and pauses.
 *
 * A Reel with no owner (ig_user_id NULL) belongs to the server's own account,
 * IG_USER_ID. That account's token is in KV (ig_token), its name and defaults in
 * env and src/voice.ts. Every other account is a row in `accounts`, made at
 * /connect, and is only ever worked for with the token in that row.
 *
 * What can stop an account:
 *   - the kill switch, KV key "paused": everything, for everyone;
 *   - a token error: that account only. A connected account's row gets
 *     paused_by 'token' (connecting again lifts it); for the server's own account
 *     it is the same KV key, with `account` in the value;
 *   - accounts.paused_at, from the dashboard.
 */
import { notify } from "./alerts";
import { getAccessToken, PAUSED_KEY } from "./instagram";
import { decryptToken } from "./token-crypto";
import type { Env, ReelRow } from "./types";
import { DEFAULT_VOICE, parseVoice, type Voice } from "./voice";

/** SQL on reels: the Reel belongs to an account. Binds IG_USER_ID, then the account. */
export const REEL_OF = "COALESCE(ig_user_id, ?) = ?";

export const isOwnAccount = (env: Env, igUserId: string) => igUserId === env.IG_USER_ID;
export const isOwnReel = (env: Env, reel: Pick<ReelRow, "ig_user_id">) => !reel.ig_user_id || isOwnAccount(env, reel.ig_user_id);

/**
 * SQL on comments: those on an account's Reels. Binds the account. A comment whose
 * Reel is no longer stored counts as the server's own, as it always did.
 */
export const commentsOf = (env: Env, igUserId: string) =>
  isOwnAccount(env, igUserId)
    ? "media_id NOT IN (SELECT media_id FROM reels WHERE ig_user_id <> ?)"
    : "media_id IN (SELECT media_id FROM reels WHERE ig_user_id = ?)";

/** Env for API calls made as a connected account: its ID, and the host and version its login used. */
export const envFor = (env: Env, igUserId: string): Env =>
  isOwnAccount(env, igUserId) ? env : { ...env, IG_USER_ID: igUserId, IG_GRAPH_HOST: "graph.facebook.com", IG_API_VERSION: env.FB_API_VERSION ?? "v27.0" };

export interface Account {
  id: string;
  /** The server's own account. */
  own: boolean;
  /** Without @. */
  username: string | undefined;
  /**
   * Env for Instagram calls as this account. In it IG_USER_ID and IG_USERNAME are
   * this account's, so never ask it what is the server's own.
   */
  api: Env;
  /** Paused in its row: by the creator, by you, or by a token error. The kill switch is separate (stopped()). */
  paused: boolean;
  /** Set in the dashboard; null = the default (src/ratelimit.ts, dmLimit). */
  dmPerHour: number | null;
  /** null: the server's own persona in src/voice.ts. Never null for another account. */
  voice: Voice | null;
  /** null: there is none. Throws when the stored one can't be decrypted. */
  token(): Promise<string | null>;
  /** accounts.access_token as stored. */
  storedToken: string | null;
}

type Row = { username: string; access_token: string; paused_at: number | null; dm_per_hour: number | null; voice: string | null };

/** An account by its ID, or a Reel's owner (null = the server's own). Null when it isn't connected any more. */
export async function loadAccount(env: Env, owner: string | null | undefined): Promise<Account | null> {
  const id = owner || env.IG_USER_ID;
  const own = isOwnAccount(env, id);
  const row = await env.DB.prepare("SELECT username, access_token, paused_at, dm_per_hour, voice FROM accounts WHERE ig_user_id = ?").bind(id).first<Row>();
  if (!row && !own) return null;
  const voice = parseVoice(row?.voice);
  return {
    id,
    own,
    username: own ? env.IG_USERNAME : row!.username,
    api: own ? env : { ...envFor(env, id), IG_USERNAME: row!.username },
    paused: row?.paused_at != null,
    dmPerHour: row?.dm_per_hour ?? null,
    voice: own ? voice : (voice ?? DEFAULT_VOICE),
    token: () => (own ? getAccessToken(env) : decryptToken(env, id, row!.access_token)),
    storedToken: row?.access_token ?? null,
  };
}

/** The token of a connected account; null once it is disconnected. */
export async function accountToken(env: Env, igUserId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT access_token FROM accounts WHERE ig_user_id = ?").bind(igUserId).first<{ access_token: string }>();
  return row ? decryptToken(env, igUserId, row.access_token) : null;
}

// ---------- pauses ----------

/** Is this "paused" value about the server's own account only? Anything else in that key is the kill switch. */
function ownOnly(value: string): boolean {
  try {
    return typeof (JSON.parse(value) as { account?: unknown } | null)?.account === "string";
  } catch {
    return false;
  }
}

/** For stopped(): only the kill switch, which stops every account. */
export const EVERYONE = "";

/** Why nothing may be sent for this account, from the "paused" key; null when it may. */
export async function stopped(env: Env, igUserId: string): Promise<string | null> {
  const value = await env.TOKENS.get(PAUSED_KEY);
  return value && (isOwnAccount(env, igUserId) || !ownOnly(value)) ? value : null;
}

/** Stop the server's own account, and only that one, until POST /admin/resume. Never replaces the kill switch. */
export async function pauseOwn(env: Env, reason: string, now: number): Promise<void> {
  const value = await env.TOKENS.get(PAUSED_KEY);
  if (value && !ownOnly(value)) return;
  await env.TOKENS.put(PAUSED_KEY, JSON.stringify({ reason, at: now, account: env.IG_USER_ID }));
}

/** Meta refused this account's token (190) or a permission: stop this account, and no other. */
export async function pauseOnTokenError(
  env: Env,
  acct: Account,
  reason: string,
  now: number,
  ownAlert: { event: string; text: string; fields?: Record<string, unknown> },
): Promise<void> {
  if (acct.own) {
    await pauseOwn(env, reason, now);
    return notify(env, ownAlert.event, ownAlert.text, ownAlert.fields);
  }
  // Not over another pause, and not if the creator connected again since this token was read.
  const { meta } = await env.DB.prepare(
    "UPDATE accounts SET paused_at = ?, paused_by = 'token', pause_reason = ?, updated_at = ? WHERE ig_user_id = ? AND paused_at IS NULL AND access_token = ?",
  )
    .bind(now, reason, now, acct.id, acct.storedToken)
    .run();
  if (!meta.changes) return;
  await audit(env, acct.id, "system", "pause", { reason }).run();
  await notify(env, "account.paused", `Paused @${acct.username}: Instagram refused its token (${reason}). The creator has to connect again; other accounts go on.`, {
    ...ownAlert.fields,
    ig_user_id: acct.id,
  });
}

/** For alerts: whose it is, and a throttle of its own, so one account's alerts don't hide another's. */
export const alertFor = (acct: Account, event: string) => ({
  prefix: acct.own ? "" : `@${acct.username}: `,
  throttleKey: acct.own ? event : `${event}:${acct.id}`,
});

export function audit(env: Env, igUserId: string, actor: "creator" | "operator" | "system", action: string, detail?: unknown): D1PreparedStatement {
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
