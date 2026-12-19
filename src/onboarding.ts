/**
 * Instagram onboarding for Makable DM, with the Instagram API with Unified Login: a
 * creator logs in with Instagram or Facebook (Facebook Login for Business), shares an
 * Instagram professional account from their business portfolio, and sees what's connected.
 *
 *   GET  /                                → redirect to /connect
 *   GET  /connect                         the "Continue with Instagram" page
 *   GET  /auth/instagram                  starts the login (state in KV + cookie)
 *   GET  /auth/instagram/callback         code → token → business + Instagram accounts → webhooks → import Reels → /app
 *   GET  /account                         the connected account (needs the session cookie)
 *   POST /account/disconnect              forgets the whole connection: every account and token of it
 *   POST /auth/instagram/deauthorize      Meta: the owner removed the app (signed_request)
 *   POST /auth/instagram/data-deletion    Meta: the owner asked for their data to be deleted
 *   GET  /connect/deletion?id=…           status page the data deletion answer points to
 *
 * Needs LOGIN_APP_ID and LOGIN_APP_SECRET (the Makable DM Meta app's App ID and App secret,
 * under App settings → Basic; not an Instagram app ID), LOGIN_CONFIG_ID (the Facebook Login
 * for Business configuration marked "Instagram Login Compatible"), SESSION_SECRET and
 * TOKEN_ENC_KEY, which encrypts the tokens we store.
 * Without them /connect says it isn't set up and nothing else answers.
 *
 * The redirect URL is this Worker's origin + /auth/instagram/callback; it must be saved
 * under Instagram API → API setup with Unified login → Redirect URL exactly.
 *
 * The token is a Business Integration System User Access Token: it belongs to the
 * creator's business portfolio, covers every Instagram account they shared, is used on
 * graph.facebook.com with the Instagram account ID in the path, and (with our
 * configuration) never expires. It stops working if they remove the app from their
 * portfolio; then they connect again.
 */
import { isOwnAccount, removeConnections, restorePause } from "./accounts";
import { notify } from "./alerts";
import { importReels } from "./discover";
import { log } from "./log";
import type { Env } from "./types";
import { decryptToken, encryptToken, tokenKeySet } from "./token-crypto";
import { resetReelCache, safeEqual } from "./webhook";

/** What the login configuration asks for. The configuration enforces them; we only show them. */
export const SCOPES = ["instagram_basic", "instagram_manage_comments", "instagram_manage_messages"] as const;
export const WEBHOOK_FIELDS = "comments";

const SESSION_TTL_S = 30 * 24 * 3600;
const STATE_TTL_S = 600;

interface CookieSpec {
  name: string;
  path: string;
  ttl: number;
}
const SESSION_COOKIE: CookieSpec = { name: "mdm_session", path: "/", ttl: SESSION_TTL_S };
const STATE_COOKIE: CookieSpec = { name: "mdm_state", path: "/auth/instagram", ttl: STATE_TTL_S };
const STATE_KEY = (s: string) => `oauth_state:${s}`;
const AUTHORIZE_URL = "https://www.facebook.com/dialog/oauth";
const graph = (env: Env) => `https://graph.facebook.com/${env.FB_API_VERSION ?? "v27.0"}`;
const DELETION_INFO_URL = "/data-deletion"; // src/legal.ts, same Worker
const PRIVACY_URL = "/privacy";
const TERMS_URL = "/terms";

export interface AccountRow {
  ig_user_id: string;
  /** The app-scoped ID of the business integration system user (/me with the token). */
  app_user_id: string | null;
  client_business_id: string | null;
  username: string;
  name: string | null;
  account_type: string | null;
  profile_picture_url: string | null;
  /** As stored: encrypted (src/token-crypto.ts). */
  access_token: string;
  token_expires_at: number | null;
  permissions: string | null;
  webhooks_subscribed: number;
  connected_at: number;
  updated_at: number;
  /** Set in the dashboard (src/dashboard.ts). */
  voice: string | null;
  dm_per_hour: number | null;
  /** 1: DMs end with "Sent automatically". */
  dm_footer: number;
  paused_at: number | null;
  /** token: Instagram refused its token; connecting again lifts it. */
  paused_by: "creator" | "operator" | "token" | null;
  pause_reason: string | null;
}

/** What a login knows about an account; the rest is set in the dashboard, and kept when connecting again. */
type NewAccount = Omit<AccountRow, "voice" | "dm_per_hour" | "dm_footer" | "paused_at" | "paused_by" | "pause_reason">;

export const loginConfigured = (env: Env) =>
  Boolean(env.LOGIN_APP_ID && env.LOGIN_APP_SECRET && env.LOGIN_CONFIG_ID && env.SESSION_SECRET && tokenKeySet(env));

type Handler = (request: Request, env: Env, url: URL) => Promise<Response> | Response;

/** Routes that answer even before the app settings are in place. */
const PUBLIC_ROUTES = new Map<string, Handler>([
  ["GET /", () => redirect("/connect")],
  ["GET /connect", connectPage],
  ["GET /connect/deletion", (_request, _env, url) => deletionStatusPage(url)],
]);

/** Routes that need the login settings (see loginConfigured). */
const LOGIN_ROUTES = new Map<string, Handler>([
  ["GET /auth/instagram", (_request, env, url) => startLogin(env, url)],
  ["GET /auth/instagram/callback", callback],
  ["GET /account", accountPage],
  ["POST /account/disconnect", disconnect],
  ["POST /auth/instagram/deauthorize", (request, env, url) => metaCallback(request, env, url, "deauthorize")],
  ["POST /auth/instagram/data-deletion", (request, env, url) => metaCallback(request, env, url, "data_deletion")],
]);

const ONBOARDING_PATHS = new Set([...PUBLIC_ROUTES.keys(), ...LOGIN_ROUTES.keys()].map((route) => route.split(" ")[1]));

export const isOnboardingPath = (path: string) => ONBOARDING_PATHS.has(path);

export async function handleOnboarding(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  const open = PUBLIC_ROUTES.get(route);
  if (open) return open(request, env, url);
  if (!loginConfigured(env)) return page("Not set up", notSetUp(), 503);
  const handler = LOGIN_ROUTES.get(route);
  return handler ? handler(request, env, url) : new Response("method not allowed", { status: 405 });
}

// ── Login ────────────────────────────────────────────────────────────────────

export const redirectUri = (url: URL) => `${url.origin}/auth/instagram/callback`;

async function startLogin(env: Env, url: URL): Promise<Response> {
  const state = randomToken();
  await env.TOKENS.put(STATE_KEY(state), "1", { expirationTtl: STATE_TTL_S });
  const auth = new URL(AUTHORIZE_URL);
  auth.searchParams.set("client_id", env.LOGIN_APP_ID!);
  auth.searchParams.set("config_id", env.LOGIN_CONFIG_ID!);
  auth.searchParams.set("redirect_uri", redirectUri(url));
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("override_default_response_type", "true");
  // Always offer both Instagram and Facebook, instead of continuing as whoever is logged in to Facebook.
  auth.searchParams.set("prompt", "login");
  auth.searchParams.set("state", state);
  return redirect(auth.toString(), [setCookie(STATE_COOKIE, state)]);
}

async function callback(request: Request, env: Env, url: URL): Promise<Response> {
  const clearState = clearCookie(STATE_COOKIE);
  if (!(await consumeState(request, env, url))) {
    return failPage("That sign-in link has expired or was opened in another browser. Please start again.", 400, [clearState]);
  }

  // The owner pressed "Cancel", or Meta refused.
  if (url.searchParams.get("error")) {
    log("info", "onboarding.denied", { error: url.searchParams.get("error"), reason: url.searchParams.get("error_reason") });
    return failPage("Instagram didn't connect, so nothing was changed. You can try again whenever you're ready.", 200, [clearState]);
  }
  const code = (url.searchParams.get("code") ?? "").replace(/#_$/, "");
  if (!code) return failPage("Instagram didn't send a sign-in code. Please start again.", 400, [clearState]);

  const result = await connectAccount(env, { code, redirectUri: redirectUri(url) });
  if (!result.ok) return failPage(result.message, 502, [clearState]);

  const session = await sessionValue(env, result.account);
  return redirect("/app", [clearState, setCookie(SESSION_COOKIE, session)]);
}

/** True when the state came back both in the URL and in our cookie, and was issued here. Each state works once. */
async function consumeState(request: Request, env: Env, url: URL): Promise<boolean> {
  const state = url.searchParams.get("state");
  if (!state) {
    log("warn", "onboarding.bad_state", { has_state: false });
    return false;
  }
  const known = await env.TOKENS.get(STATE_KEY(state));
  await env.TOKENS.delete(STATE_KEY(state));
  const cookieState = readCookie(request, STATE_COOKIE) ?? "";
  const ok = known !== null && safeEqual(state, cookieState);
  if (!ok) log("warn", "onboarding.bad_state", { has_state: true, known: known !== null, has_cookie: Boolean(cookieState) });
  return ok;
}

export interface OAuthCode {
  code: string;
  redirectUri: string;
}

/** The first account shared is the one this browser signs in to. */
type ConnectResult = { ok: true; account: NewAccount; connected: number } | { ok: false; message: string };

interface Token {
  accessToken: string;
  expiresAt: number | null;
}

interface Business {
  appUserId: string;
  clientBusinessId: string | null;
}

interface Profile {
  igUserId: string;
  username: string;
  name: string | null;
  pictureUrl: string | null;
}

/** A step of connectAccount failed; message is what the owner sees. */
class ConnectFailure extends Error {}

const TRY_AGAIN = "Something went wrong while connecting to Instagram. Please try again in a minute.";
const NO_ACCOUNT =
  "No Instagram account was shared with Makable DM. Please connect again and pick your Instagram professional account when asked which assets to share.";

/** code → token → business + shared Instagram accounts → webhook subscription → one accounts row each. */
export async function connectAccount(env: Env, oauth: OAuthCode): Promise<ConnectResult> {
  try {
    const token = await exchangeCode(env, oauth);
    const business = await fetchBusiness(env, token);
    const profiles = await fetchInstagramAccounts(env, token);
    const rows: NewAccount[] = [];
    for (const profile of profiles) {
      const subscribed = await subscribeWebhooks(env, token, profile);
      rows.push(accountRow(token, business, profile, subscribed));
    }
    const accounts = await saveAccounts(env, rows);
    log("info", "onboarding.connected", {
      ig_user_ids: accounts.map((a) => a.ig_user_id),
      client_business_id: business.clientBusinessId,
      webhooks: accounts.map((a) => a.webhooks_subscribed),
    });
    await Promise.all(accounts.map((a) => importReels(env, a.ig_user_id, Date.now())));
    return { ok: true, account: accounts[0], connected: accounts.length };
  } catch (e) {
    if (e instanceof ConnectFailure) return { ok: false, message: e.message };
    throw e;
  }
}

/** 1. The code for a Business Integration System User Access Token (server to server, Meta app secret). */
async function exchangeCode(env: Env, oauth: OAuthCode): Promise<Token> {
  const q = new URLSearchParams({
    client_id: env.LOGIN_APP_ID!,
    client_secret: env.LOGIN_APP_SECRET!,
    redirect_uri: oauth.redirectUri,
    code: oauth.code,
  });
  const res = await callJson(`${graph(env)}/oauth/access_token?${q}`);
  const t = res.ok ? (res.data as { access_token?: string; expires_in?: number } | null) : null;
  if (!t?.access_token) failStep("onboarding.code_exchange_failed", res);
  // No expires_in (or 0) means the token never expires, as our configuration asks.
  return { accessToken: t.access_token, expiresAt: t.expires_in ? Date.now() + t.expires_in * 1000 : null };
}

/**
 * 2. Who the token is. Meta's deauthorize and data deletion callbacks find the account by this ID, so
 * without it we don't connect. The business portfolio ID (to manage the token later) may be missing.
 */
async function fetchBusiness(env: Env, token: Token): Promise<Business> {
  const res = await callJson(`${graph(env)}/me?fields=client_business_id&access_token=${enc(token.accessToken)}`);
  const me = res.ok ? (res.data as { id?: string | number; client_business_id?: string | number } | null) : null;
  const appUserId = idString(me?.id);
  if (!appUserId) failStep("onboarding.identity_failed", res);
  if (!me?.client_business_id) log("warn", "onboarding.business_id_missing", { status: res.status, error: res.error });
  return { appUserId, clientBusinessId: idString(me?.client_business_id) };
}

interface InstagramAccount {
  id?: string | number;
  username?: string;
  name?: string;
  profile_picture_url?: string;
}

/** Every page of the accounts shared with the token. A page that fails fails the login, rather than connecting only some. */
async function listInstagramAccounts(env: Env, token: Token): Promise<InstagramAccount[]> {
  const rows: InstagramAccount[] = [];
  let next: string | undefined =
    `${graph(env)}/me/assigned_instagram_accounts?fields=id,username,name,profile_picture_url&access_token=${enc(token.accessToken)}`;
  while (next) {
    const res: CallResult = await callJson(next);
    if (!res.ok) failStep("onboarding.accounts_failed", res);
    const body = res.data as { data?: InstagramAccount[]; paging?: { next?: string } } | null;
    rows.push(...(body?.data ?? []));
    next = body?.paging?.next;
  }
  return rows;
}

/** 3. The Instagram accounts the creator shared, with what /account shows. */
async function fetchInstagramAccounts(env: Env, token: Token): Promise<Profile[]> {
  const rows = (await listInstagramAccounts(env, token)).filter((r) => r.id != null && r.username);
  if (!rows.length) {
    log("warn", "onboarding.no_instagram_account", {});
    throw new ConnectFailure(NO_ACCOUNT);
  }
  return rows.map((r) => ({ igUserId: String(r.id), username: r.username!, name: r.name ?? null, pictureUrl: r.profile_picture_url ?? null }));
}

/** 4. Comment webhooks for this account, and no others: we never read its inbox. Not fatal: shown on /account. */
async function subscribeWebhooks(env: Env, token: Token, profile: Profile): Promise<boolean> {
  const res = await callJson(
    `${graph(env)}/${enc(profile.igUserId)}/subscribed_apps?subscribed_fields=${WEBHOOK_FIELDS}&access_token=${enc(token.accessToken)}`,
    { method: "POST" },
  );
  const subscribed = res.ok && (res.data as { success?: boolean } | null)?.success === true;
  if (!subscribed) log("warn", "onboarding.subscribe_failed", { ig_user_id: profile.igUserId, status: res.status, error: res.error });
  return subscribed;
}

function accountRow(token: Token, business: Business, profile: Profile, subscribed: boolean): NewAccount {
  const now = Date.now();
  return {
    ig_user_id: profile.igUserId,
    app_user_id: business.appUserId,
    client_business_id: business.clientBusinessId,
    username: profile.username,
    name: profile.name,
    account_type: null, // graph.facebook.com doesn't say Business or Creator
    profile_picture_url: profile.pictureUrl,
    access_token: token.accessToken,
    token_expires_at: token.expiresAt,
    permissions: SCOPES.join(","),
    webhooks_subscribed: subscribed ? 1 : 0,
    connected_at: now,
    updated_at: now,
  };
}

/** 5. Saves all the accounts or, if one fails, none: no token stays behind from a login that didn't finish. */
async function saveAccounts(env: Env, accounts: NewAccount[]): Promise<NewAccount[]> {
  const upserts = await Promise.all(accounts.map((account) => upsertAccount(env, account)));
  const saved = await env.DB.batch<{ connected_at: number }>([
    ...upserts,
    ...accounts.filter((a) => isOwnAccount(env, a.ig_user_id)).map((a) => restorePause(env, a.connected_at)),
  ]);
  resetReelCache();
  return accounts.map((account, i) => ({ ...account, connected_at: saved[i].results[0]?.connected_at ?? account.connected_at }));
}

/**
 * Insert, or update an account that is already connected. Connecting again keeps connected_at, and
 * sessions with it, and lifts a pause the old token caused.
 */
async function upsertAccount(env: Env, account: NewAccount): Promise<D1PreparedStatement> {
  const sealed = await encryptToken(env, account.ig_user_id, account.access_token);
  return env.DB.prepare(
    `INSERT INTO accounts (ig_user_id, app_user_id, client_business_id, username, name, account_type, profile_picture_url,
                           access_token, token_expires_at, permissions, webhooks_subscribed, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ig_user_id) DO UPDATE SET
       app_user_id = excluded.app_user_id, client_business_id = excluded.client_business_id,
       username = excluded.username, name = excluded.name,
       account_type = excluded.account_type, profile_picture_url = excluded.profile_picture_url,
       access_token = excluded.access_token, token_expires_at = excluded.token_expires_at,
       permissions = excluded.permissions, webhooks_subscribed = excluded.webhooks_subscribed,
       updated_at = excluded.updated_at,
       paused_at = CASE WHEN accounts.paused_by = 'token' THEN NULL ELSE accounts.paused_at END,
       pause_reason = CASE WHEN accounts.paused_by = 'token' THEN NULL ELSE accounts.pause_reason END,
       paused_by = CASE WHEN accounts.paused_by = 'token' THEN NULL ELSE accounts.paused_by END
     RETURNING connected_at`,
  )
    .bind(
      account.ig_user_id,
      account.app_user_id,
      account.client_business_id,
      account.username,
      account.name,
      account.account_type,
      account.profile_picture_url,
      sealed,
      account.token_expires_at,
      account.permissions,
      account.webhooks_subscribed,
      account.connected_at,
      account.updated_at,
    );
}

function failStep(event: string, res: CallResult): never {
  log("error", event, { status: res.status, error: res.error });
  throw new ConnectFailure(TRY_AGAIN);
}

const idString = (id: string | number | undefined | null) => (id != null ? String(id) : null);

// ── Account ──────────────────────────────────────────────────────────────────

export async function getAccount(env: Env, igUserId: string): Promise<AccountRow | null> {
  return env.DB.prepare("SELECT * FROM accounts WHERE ig_user_id = ?").bind(igUserId).first<AccountRow>();
}

/**
 * Every account of the same connection. One login stores the same app_user_id (who its token is) for each
 * account the creator shared; a later login may share fewer, leaving the others with an older token.
 */
export async function connectionAccounts(env: Env, account: AccountRow): Promise<AccountRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE ig_user_id = ? OR app_user_id = ? ORDER BY username")
    .bind(account.ig_user_id, account.app_user_id)
    .all<AccountRow>();
  return results;
}

/** The account this request's session was made for, if that connection still exists. */
export async function sessionAccount(request: Request, env: Env): Promise<AccountRow | null> {
  const session = await readSession(request, env);
  if (!session) return null;
  const account = await getAccount(env, session.igUserId);
  // A session from before a disconnect must not open a later connection of the same account.
  return account?.connected_at === session.connectedAt ? account : null;
}

async function accountPage(request: Request, env: Env): Promise<Response> {
  const account = await sessionAccount(request, env);
  if (!account) return redirect("/connect", readCookie(request, SESSION_COOKIE) ? [clearCookie(SESSION_COOKIE)] : []);
  const others = (await connectionAccounts(env, account)).filter((a) => a.ig_user_id !== account.ig_user_id);
  return page(`@${account.username}`, accountHtml(account, others, disconnectNote(env, [account, ...others])));
}

async function disconnect(request: Request, env: Env, url: URL): Promise<Response> {
  if (!sameOrigin(request, url)) return new Response("forbidden", { status: 403 });
  const account = await sessionAccount(request, env);
  const removed = account ? await forgetConnection(env, account) : [];
  return redirect(`/connect?disconnected=${hasOwn(env, removed) ? "own" : "1"}`, [clearCookie(SESSION_COOKIE)]);
}

const hasOwn = (env: Env, accounts: AccountRow[]) => accounts.some((a) => isOwnAccount(env, a.ig_user_id));
const OWN_DATA_KEPT = "This server's own account keeps its Reels and comments, and goes on answering with the server's token.";

/** Disconnects every account of the connection and deletes its data, so no copy of its tokens stays behind. */
async function forgetConnection(env: Env, account: AccountRow): Promise<AccountRow[]> {
  const accounts = await connectionAccounts(env, account);
  // Best effort: stop the webhooks before the tokens are forgotten.
  await Promise.all(accounts.map((a) => unsubscribeWebhooks(env, a)));
  await removeAccounts(env, accounts);
  log("info", "onboarding.disconnected", { ig_user_ids: accounts.map((a) => a.ig_user_id) });
  return accounts;
}

async function unsubscribeWebhooks(env: Env, a: AccountRow): Promise<void> {
  try {
    const token = await decryptToken(env, a.ig_user_id, a.access_token);
    await callJson(`${graph(env)}/${enc(a.ig_user_id)}/subscribed_apps?access_token=${enc(token)}`, { method: "DELETE" });
  } catch (err) {
    log("warn", "onboarding.unsubscribe_failed", { ig_user_id: a.ig_user_id, error: String(err) });
  }
}

/** Meta's callbacks: userId is an app_user_id or, in case Meta sends it, an Instagram account ID. */
async function deleteAccounts(env: Env, userId: string): Promise<AccountRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE ig_user_id = ? OR app_user_id = ?").bind(userId, userId).all<AccountRow>();
  await removeAccounts(env, results);
  return results;
}

/** The accounts, their tokens, Reels, comments and settings, all or nothing. */
async function removeAccounts(env: Env, accounts: AccountRow[]): Promise<void> {
  if (!accounts.length) return;
  await env.DB.batch(removeConnections(env, accounts));
  resetReelCache(); // the webhook stops taking their comments now, not in a minute
}

// ── Meta's deauthorize and data deletion callbacks ───────────────────────────

async function metaCallback(request: Request, env: Env, url: URL, kind: "deauthorize" | "data_deletion"): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const signed = form?.get("signed_request");
  const payload = typeof signed === "string" ? await parseSignedRequest(signed, env.LOGIN_APP_SECRET!) : null;
  const userId = payload?.user_id != null ? String(payload.user_id) : "";
  if (!userId) {
    log("warn", `onboarding.${kind}_bad_request`, {});
    return Response.json({ error: "invalid signed_request" }, { status: 400 });
  }
  // user_id is the app-scoped ID Meta knows the connection by; we match it against /me's id from the
  // token (app_user_id) and, in case Meta sends it, an Instagram account ID.
  const deleted = await deleteAccounts(env, userId);
  log("info", `onboarding.${kind}`, { user_id: userId, deleted: deleted.length });
  // Either it was disconnected here before, or Meta sent an ID we don't store: someone has to check.
  if (!deleted.length) {
    const what = kind === "deauthorize" ? "app removal" : "data deletion request";
    await notify(
      env,
      "onboarding.callback_unmatched",
      `Meta sent a ${what} for user ${userId}, but no connected account has that ID. If it wasn't disconnected already, delete its accounts row by hand.`,
      { kind, user_id: userId },
    );
  }
  if (kind === "deauthorize") return Response.json({ success: true });
  const code = randomToken().slice(0, 16);
  return Response.json({ url: `${url.origin}/connect/deletion?id=${code}${hasOwn(env, deleted) ? "&own=1" : ""}`, confirmation_code: code });
}

/** Meta's signed_request: base64url(HMAC-SHA256(payload)) + "." + base64url(JSON). */
export async function parseSignedRequest(signed: string, secret: string): Promise<{ user_id?: string | number; algorithm?: string } | null> {
  const [sig, payload] = signed.split(".", 2);
  if (!sig || !payload) return null;
  const expected = toBase64Url(await hmac(secret, payload));
  if (!safeEqual(sig.replace(/=+$/, ""), expected)) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return data?.algorithm && String(data.algorithm).toUpperCase() !== "HMAC-SHA256" ? null : data;
  } catch {
    return null;
  }
}

// ── Session ──────────────────────────────────────────────────────────────────

export interface Session {
  igUserId: string;
  connectedAt: number;
}

/**
 * "<ig_user_id>.<connected_at>.<expires, s>.<hmac>". connected_at ties the session to one connection:
 * once the account is disconnected and connected again, older sessions no longer match the row.
 */
export async function sessionValue(env: Env, account: Pick<AccountRow, "ig_user_id" | "connected_at">, now = Date.now()): Promise<string> {
  const body = `${account.ig_user_id}.${account.connected_at}.${Math.floor(now / 1000) + SESSION_TTL_S}`;
  return `${body}.${await signSession(env, body)}`;
}

/** The Set-Cookie header that signs this browser in to an account. */
export const sessionCookie = async (env: Env, account: Pick<AccountRow, "ig_user_id" | "connected_at">) =>
  setCookie(SESSION_COOKIE, await sessionValue(env, account));

export async function readSession(request: Request, env: Env, now = Date.now()): Promise<Session | null> {
  const raw = readCookie(request, SESSION_COOKIE) ?? "";
  const cut = raw.lastIndexOf(".");
  if (cut < 0 || !safeEqual(raw.slice(cut + 1), await signSession(env, raw.slice(0, cut)))) return null;
  const [igUserId, connectedAt, expires] = raw.slice(0, cut).split(".");
  // NaN (a malformed or older cookie) fails this too.
  if (!(Number(expires) * 1000 >= now)) return null;
  return { igUserId, connectedAt: Number(connectedAt) };
}

const signSession = async (env: Env, body: string) => toBase64Url(await hmac(env.SESSION_SECRET!, body));

// ── Pages ────────────────────────────────────────────────────────────────────

async function connectPage(request: Request, env: Env, url: URL): Promise<Response> {
  if (!loginConfigured(env)) return page("Not set up", notSetUp(), 503);
  const signedIn = (await readSession(request, env)) !== null;
  const disconnected = url.searchParams.get("disconnected");
  const notice = disconnected
    ? `<p class="notice">Your Instagram account is disconnected. Its access token and ${disconnected === "own" ? `settings are deleted. ${OWN_DATA_KEPT}` : "data are deleted."}</p>`
    : "";
  return page(
    "Connect your Instagram account",
    `${notice}
    <h1>Answer every “link please” comment automatically</h1>
    <p class="lead">Makable DM replies to the comments on your Reels for you. When someone comments asking for what your Reel offers,
    they get your link in their DMs within seconds, and a short public reply under their comment.</p>
    <div class="card">
      <h2>What Makable DM will be able to do</h2>
      <ul class="perms">
        <li><strong>See your profile</strong>: your username, name and profile picture, so we know which account is connected.</li>
        <li><strong>Read and reply to comments</strong> on your own posts and Reels.</li>
        <li><strong>Send one private reply</strong> to people who comment asking for your link. We never message anyone else, never send promotions, and never read your inbox.</li>
      </ul>
      <p class="small">You need an Instagram professional account (Business or Creator). You can log in with Instagram or Facebook;
      Meta then asks which business portfolio and Instagram account to share (it can create a portfolio for you). You can disconnect at any time.</p>
      <a class="button" href="/auth/instagram">Continue with Instagram</a>
      <p class="small">By continuing you agree to the <a href="${TERMS_URL}">Terms of Service</a> and the <a href="${PRIVACY_URL}">Privacy Policy</a>.</p>
      ${signedIn ? `<p class="small"><a href="/app">Already connected? Open your dashboard</a></p>` : ""}
    </div>`,
  );
}

const names = (accounts: AccountRow[]) => accounts.map((a) => `@${esc(a.username)}`).join(", ");

/** What "Disconnect" on the account page does. */
function disconnectNote(env: Env, accounts: AccountRow[]): string {
  const also = accounts.length > 1 ? `Also disconnects ${names(accounts.slice(1))}, from the same connection. ` : "";
  const own = accounts.find((a) => isOwnAccount(env, a.ig_user_id));
  if (!own) return `${also}Deletes your access token, your imported Reels and your settings.`;
  const rest = accounts.filter((a) => a !== own);
  const deleted = rest.length ? `access token, your settings and the imported Reels of ${names(rest)}` : "access token and your settings";
  return `${also}Deletes your ${deleted}. @${esc(own.username)} is this server's own account: it keeps its Reels and comments, and goes on answering with the server's token.`;
}

function accountHtml(a: AccountRow, others: AccountRow[], disconnectNote: string): string {
  const granted = (a.permissions ?? "").split(",").filter(Boolean);
  const type = a.account_type === "MEDIA_CREATOR" ? "Creator account" : a.account_type === "BUSINESS" ? "Business account" : "Professional account";
  const expires = a.token_expires_at ? new Date(a.token_expires_at).toUTCString().slice(5, 16) : "Never (until you disconnect or remove the app)";
  return `
    <p class="notice ok">Your Instagram account is connected.</p>
    <div class="card profile">
      ${
        a.profile_picture_url
          ? `<img class="avatar" src="${esc(a.profile_picture_url)}" alt="" width="72" height="72" referrerpolicy="no-referrer">`
          : `<div class="avatar placeholder">${esc(a.username.slice(0, 1).toUpperCase())}</div>`
      }
      <div>
        <h1>@${esc(a.username)}</h1>
        ${a.name ? `<p class="name">${esc(a.name)}</p>` : ""}
        <p class="small">${type} · Instagram ID ${esc(a.ig_user_id)}</p>
      </div>
    </div>
    <div class="card">
      <h2>Connection</h2>
      <dl>
        <dt>Connected</dt><dd>${esc(new Date(a.connected_at).toUTCString().slice(5, 22))} UTC</dd>
        <dt>Comment notifications</dt><dd>${a.webhooks_subscribed ? "On" : "Not on yet: connect again to retry"}</dd>
        ${others.length ? `<dt>Also connected</dt><dd>${names(others)}</dd>` : ""}
        <dt>Access expires</dt><dd>${esc(expires)}</dd>
        <dt>Permissions</dt><dd>${granted.length ? granted.map((p) => `<code>${esc(p)}</code>`).join(" ") : "–"}</dd>
      </dl>
    </div>
    <div class="card">
      <h2>What happens next</h2>
      <p>Pick the Reels to automate and the message each one sends in your dashboard.</p>
      <a class="button" href="/app">Open your dashboard</a>
    </div>
    <form method="post" action="/account/disconnect" class="disconnect">
      <button type="submit" class="secondary">Disconnect Instagram</button>
      <span class="small">${disconnectNote}</span>
    </form>`;
}

function deletionStatusPage(url: URL): Response {
  const id = (url.searchParams.get("id") ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return page(
    "Data deletion",
    `<h1>Data deletion</h1>
    <p>${id ? `Request <code>${esc(id)}</code>: ` : ""}we received your request. ${
      url.searchParams.get("own")
        ? `The Instagram account's connection, access token and settings are deleted. ${OWN_DATA_KEPT}`
        : "The Instagram account, its access token, Reels, comments and settings are deleted from Makable DM right away, or within 30 days if we have to find the account by hand."
    }</p>
    <p>For anything else, see our <a href="${DELETION_INFO_URL}">data deletion page</a>.</p>`,
  );
}

function notSetUp(): string {
  return `<h1>Instagram sign-in isn't set up yet</h1>
    <p>This server is missing its login settings (LOGIN_APP_ID, LOGIN_APP_SECRET, LOGIN_CONFIG_ID, SESSION_SECRET and TOKEN_ENC_KEY).</p>`;
}

function failPage(message: string, status: number, cookies: string[] = []): Response {
  return page(
    "Couldn't connect",
    `<h1>Couldn't connect your Instagram account</h1>
    <p>${esc(message)}</p>
    <a class="button" href="/auth/instagram">Try again</a>`,
    status,
    cookies,
  );
}

const STYLE = `
  :root { color-scheme: light dark; --fg:#161616; --muted:#666; --bg:#fafafa; --card:#fff; --line:#e6e6e6; --accent:#d6246e; --ok:#1d7a46; }
  @media (prefers-color-scheme: dark) { :root { --fg:#ededed; --muted:#a0a0a0; --bg:#0f0f10; --card:#18181a; --line:#2a2a2d; --accent:#ff4f93; --ok:#5fd08f; } }
  * { box-sizing: border-box; }
  body { margin:0; font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif; color:var(--fg); background:var(--bg); }
  header, main, footer { max-width:640px; margin:0 auto; padding:0 20px; }
  header { padding-top:28px; font-weight:700; letter-spacing:-.01em; }
  header span { color:var(--accent); }
  main { padding-top:24px; padding-bottom:40px; }
  h1 { font-size:1.75rem; line-height:1.25; margin:.2em 0 .4em; letter-spacing:-.02em; }
  h2 { font-size:1.05rem; margin:0 0 .6em; }
  .lead { color:var(--muted); font-size:1.05rem; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:20px 22px; margin:18px 0; }
  .perms { padding-left:1.1em; margin:0 0 12px; } .perms li { margin:6px 0; }
  .small { color:var(--muted); font-size:.875rem; }
  .button, button { display:inline-block; border:0; border-radius:10px; padding:12px 20px; font:600 1rem system-ui,sans-serif;
    color:#fff; background:linear-gradient(90deg,#f58529,#dd2a7b 55%,#8134af); text-decoration:none; cursor:pointer; }
  button.secondary { background:transparent; color:var(--fg); border:1px solid var(--line); font-weight:500; }
  .notice { border-radius:10px; padding:10px 14px; background:var(--card); border:1px solid var(--line); }
  .notice.ok { color:var(--ok); }
  .profile { display:flex; gap:18px; align-items:center; } .profile h1 { margin:0; font-size:1.4rem; }
  .profile .name { margin:0; }
  .avatar { width:72px; height:72px; border-radius:50%; object-fit:cover; flex:none; }
  .avatar.placeholder { display:grid; place-items:center; background:var(--line); font-size:1.6rem; font-weight:700; }
  dl { display:grid; grid-template-columns:max-content 1fr; gap:6px 16px; margin:0; } dt { color:var(--muted); } dd { margin:0; }
  code { font-size:.8rem; background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:1px 6px; }
  .disconnect { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  footer { padding-bottom:32px; } footer a { color:var(--muted); margin-right:14px; font-size:.875rem; }
`;

function page(title: string, body: string, status = 200, cookies: string[] = []): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · Makable DM</title><style>${STYLE}</style></head>
<body><header>makable <span>DM</span></header><main>${body}</main>
<footer><a href="${PRIVACY_URL}">Privacy policy</a><a href="${TERMS_URL}">Terms</a><a href="${DELETION_INFO_URL}">Data deletion</a><a href="mailto:support@makable.tech">support@makable.tech</a></footer>
</body></html>`;
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:; form-action 'self'; frame-ancestors 'none'",
  });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(html, { status, headers });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

function setCookie(spec: CookieSpec, value: string, maxAge = spec.ttl): string {
  return `${spec.name}=${value}; Max-Age=${maxAge}; Path=${spec.path}; HttpOnly; Secure; SameSite=Lax`;
}

const clearCookie = (spec: CookieSpec) => setCookie(spec, "", 0);

function readCookie(request: Request, spec: CookieSpec): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === spec.name) return v.join("=");
  }
  return null;
}

/** POSTs that change state must come from our own pages. */
export function sameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const referer = request.headers.get("referer");
  return referer ? new URL(referer).origin === url.origin : false;
}

interface CallResult {
  ok: boolean;
  status: number;
  data: unknown;
  error?: string;
}

async function callJson(url: string, init?: RequestInit): Promise<CallResult> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data, error: res.ok ? undefined : errorMessage(data) };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Graph API errors come as {error: {message}}, the token endpoint's as {error_message} or {error: "…"}. */
function errorMessage(data: unknown): string | undefined {
  const err = data as { error?: { message?: string } | string; error_message?: string } | null;
  if (typeof err?.error === "string") return err.error;
  return err?.error?.message ?? err?.error_message;
}

const enc = encodeURIComponent;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function randomToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
}

function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
