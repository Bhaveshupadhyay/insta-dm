/**
 * Instagram Login onboarding for Makable DM: an Instagram professional account
 * connects itself, and its owner sees what's connected.
 *
 *   GET  /                                → redirect to /connect
 *   GET  /connect                         the "Continue with Instagram" page
 *   GET  /auth/instagram                  starts OAuth (state in KV + cookie)
 *   GET  /auth/instagram/callback         code → long-lived token → profile → webhooks → /account
 *   GET  /account                         the connected account (needs the session cookie)
 *   POST /account/disconnect              forgets the account and its token
 *   POST /auth/instagram/deauthorize      Meta: the owner removed the app (signed_request)
 *   POST /auth/instagram/data-deletion    Meta: the owner asked for their data to be deleted
 *   GET  /connect/deletion?id=…           status page the data deletion answer points to
 *
 * Needs IG_LOGIN_APP_ID and IG_LOGIN_APP_SECRET (the Makable DM app's "Instagram app ID" and
 * "Instagram app secret", under the Instagram use case's API setup with Instagram login) and
 * SESSION_SECRET. Without them /connect says it isn't set up and nothing else answers.
 *
 * The redirect URI is this Worker's origin + /auth/instagram/callback; it must be listed
 * under "Business login settings → OAuth redirect URIs" exactly.
 */
import { log } from "./log";
import type { Env } from "./types";
import { safeEqual } from "./webhook";

export const SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_comments",
  "instagram_business_manage_messages",
] as const;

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
const AUTHORIZE_URL = "https://www.instagram.com/oauth/authorize";
const TOKEN_URL = "https://api.instagram.com/oauth/access_token";
const GRAPH = "https://graph.instagram.com";
const DELETION_INFO_URL = "https://makable.tech/makable-dm/data-deletion";
const PRIVACY_URL = "https://makable.tech/makable-dm/privacy";
const PROFILE_FIELDS = "user_id,username,name,account_type,profile_picture_url";

export interface AccountRow {
  ig_user_id: string;
  app_user_id: string | null;
  username: string;
  name: string | null;
  account_type: string | null;
  profile_picture_url: string | null;
  access_token: string;
  token_expires_at: number | null;
  permissions: string | null;
  webhooks_subscribed: number;
  connected_at: number;
  updated_at: number;
}

export const loginConfigured = (env: Env) => Boolean(env.IG_LOGIN_APP_ID && env.IG_LOGIN_APP_SECRET && env.SESSION_SECRET);

type Handler = (request: Request, env: Env, url: URL) => Promise<Response> | Response;

/** Routes that answer even before the app settings are in place. */
const PUBLIC_ROUTES = new Map<string, Handler>([
  ["GET /", () => redirect("/connect")],
  ["GET /connect", connectPage],
  ["GET /connect/deletion", (_request, _env, url) => deletionStatusPage(url)],
]);

/** Routes that need IG_LOGIN_APP_ID, IG_LOGIN_APP_SECRET and SESSION_SECRET. */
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

// ── OAuth ────────────────────────────────────────────────────────────────────

export const redirectUri = (url: URL) => `${url.origin}/auth/instagram/callback`;

async function startLogin(env: Env, url: URL): Promise<Response> {
  const state = randomToken();
  await env.TOKENS.put(STATE_KEY(state), "1", { expirationTtl: STATE_TTL_S });
  const auth = new URL(AUTHORIZE_URL);
  auth.searchParams.set("enable_fb_login", "0");
  auth.searchParams.set("force_authentication", "1");
  auth.searchParams.set("client_id", env.IG_LOGIN_APP_ID!);
  auth.searchParams.set("redirect_uri", redirectUri(url));
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", SCOPES.join(","));
  auth.searchParams.set("state", state);
  return redirect(auth.toString(), [setCookie(STATE_COOKIE, state)]);
}

async function callback(request: Request, env: Env, url: URL): Promise<Response> {
  const clearState = clearCookie(STATE_COOKIE);
  if (!(await consumeState(request, env, url))) {
    return failPage("That sign-in link has expired or was opened in another browser. Please start again.", 400, [clearState]);
  }

  // The owner pressed "Cancel" on Instagram, or Instagram refused.
  if (url.searchParams.get("error")) {
    log("info", "onboarding.denied", { error: url.searchParams.get("error"), reason: url.searchParams.get("error_reason") });
    return failPage("Instagram didn't connect, so nothing was changed. You can try again whenever you're ready.", 200, [clearState]);
  }
  const code = (url.searchParams.get("code") ?? "").replace(/#_$/, "");
  if (!code) return failPage("Instagram didn't send a sign-in code. Please start again.", 400, [clearState]);

  const result = await connectAccount(env, { code, redirectUri: redirectUri(url) });
  if (!result.ok) return failPage(result.message, 502, [clearState]);

  const session = await sessionValue(env, result.account);
  return redirect("/account", [clearState, setCookie(SESSION_COOKIE, session)]);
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

type ConnectResult = { ok: true; account: AccountRow } | { ok: false; message: string };

interface ShortToken {
  accessToken: string;
  appUserId: string | null;
  permissions: string | null;
}

interface LongToken {
  accessToken: string;
  expiresAt: number | null;
}

interface Profile {
  igUserId: string;
  username: string;
  name: string | null;
  accountType: string | null;
  pictureUrl: string | null;
}

/** A step of connectAccount failed; message is what the owner sees. */
class ConnectFailure extends Error {}

const TRY_AGAIN = "Something went wrong while connecting to Instagram. Please try again in a minute.";

/** code → short-lived token → long-lived token → profile → webhook subscription → accounts row. */
export async function connectAccount(env: Env, oauth: OAuthCode): Promise<ConnectResult> {
  try {
    const short = await exchangeCode(env, oauth);
    const long = await longLivedToken(env, short);
    const profile = await fetchProfile(env, long);
    const subscribed = await subscribeWebhooks(env, long, profile);
    const account = await saveAccount(env, accountRow(short, long, profile, subscribed));
    log("info", "onboarding.connected", { ig_user_id: account.ig_user_id, username: account.username, webhooks: subscribed });
    return { ok: true, account };
  } catch (e) {
    if (e instanceof ConnectFailure) return { ok: false, message: e.message };
    throw e;
  }
}

/** 1. The code for a short-lived token (1 hour), which also says which permissions were granted. */
async function exchangeCode(env: Env, oauth: OAuthCode): Promise<ShortToken> {
  const form = new URLSearchParams({
    client_id: env.IG_LOGIN_APP_ID!,
    client_secret: env.IG_LOGIN_APP_SECRET!,
    grant_type: "authorization_code",
    redirect_uri: oauth.redirectUri,
    code: oauth.code,
  });
  const res = await callJson(TOKEN_URL, { method: "POST", body: form });
  const s = res.ok ? unwrap<{ access_token: string; user_id: string | number; permissions: string | string[] }>(res.data) : null;
  if (!s?.access_token) failStep("onboarding.code_exchange_failed", res);
  const permissions = Array.isArray(s.permissions) ? s.permissions.join(",") : (s.permissions ?? null);
  requireScopes(permissions);
  return { accessToken: s.access_token, appUserId: idString(s.user_id), permissions };
}

function requireScopes(permissions: string | null): void {
  const granted = (permissions ?? "").split(",");
  const missing = permissions ? SCOPES.filter((scope) => !granted.includes(scope)) : [];
  if (!missing.length) return;
  log("warn", "onboarding.missing_permissions", { missing });
  throw new ConnectFailure(
    `Makable DM needs every permission it asks for to work. Please connect again and leave all of them on (missing: ${missing.join(", ")}).`,
  );
}

/** 2. The short-lived token for a long-lived one (60 days). */
async function longLivedToken(env: Env, short: ShortToken): Promise<LongToken> {
  const res = await callJson(
    `${GRAPH}/access_token?grant_type=ig_exchange_token&client_secret=${enc(env.IG_LOGIN_APP_SECRET!)}&access_token=${enc(short.accessToken)}`,
  );
  const l = res.ok ? (res.data as { access_token?: string; expires_in?: number } | null) : null;
  if (!l?.access_token) failStep("onboarding.long_lived_failed", res);
  return { accessToken: l.access_token, expiresAt: l.expires_in ? Date.now() + l.expires_in * 1000 : null };
}

/** 3. Who connected. */
async function fetchProfile(env: Env, token: LongToken): Promise<Profile> {
  const res = await callJson(`${GRAPH}/${env.IG_API_VERSION}/me?fields=${PROFILE_FIELDS}&access_token=${enc(token.accessToken)}`);
  const p = res.ok
    ? unwrap<{ id: string; user_id: string | number; username: string; name: string; account_type: string; profile_picture_url: string }>(res.data)
    : null;
  const igUserId = idString(p?.user_id) ?? p?.id;
  if (!igUserId || !p?.username) failStep("onboarding.profile_failed", res);
  return {
    igUserId,
    username: p.username,
    name: p.name ?? null,
    accountType: p.account_type ?? null,
    pictureUrl: p.profile_picture_url ?? null,
  };
}

/** 4. Comment and message webhooks for this account. Not fatal: shown on /account. */
async function subscribeWebhooks(env: Env, token: LongToken, profile: Profile): Promise<boolean> {
  const res = await callJson(
    `${GRAPH}/${env.IG_API_VERSION}/me/subscribed_apps?subscribed_fields=comments,messages&access_token=${enc(token.accessToken)}`,
    { method: "POST" },
  );
  const subscribed = res.ok && (res.data as { success?: boolean } | null)?.success === true;
  if (!subscribed) log("warn", "onboarding.subscribe_failed", { ig_user_id: profile.igUserId, status: res.status, error: res.error });
  return subscribed;
}

function accountRow(short: ShortToken, long: LongToken, profile: Profile, subscribed: boolean): AccountRow {
  const now = Date.now();
  return {
    ig_user_id: profile.igUserId,
    app_user_id: short.appUserId,
    username: profile.username,
    name: profile.name,
    account_type: profile.accountType,
    profile_picture_url: profile.pictureUrl,
    access_token: long.accessToken,
    token_expires_at: long.expiresAt,
    permissions: short.permissions,
    webhooks_subscribed: subscribed ? 1 : 0,
    connected_at: now,
    updated_at: now,
  };
}

/** 5. Insert, or update an account that is already connected. Connecting again keeps connected_at, and sessions with it. */
async function saveAccount(env: Env, account: AccountRow): Promise<AccountRow> {
  const saved = await env.DB.prepare(
    `INSERT INTO accounts (ig_user_id, app_user_id, username, name, account_type, profile_picture_url, access_token,
                           token_expires_at, permissions, webhooks_subscribed, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ig_user_id) DO UPDATE SET
       app_user_id = excluded.app_user_id, username = excluded.username, name = excluded.name,
       account_type = excluded.account_type, profile_picture_url = excluded.profile_picture_url,
       access_token = excluded.access_token, token_expires_at = excluded.token_expires_at,
       permissions = excluded.permissions, webhooks_subscribed = excluded.webhooks_subscribed,
       updated_at = excluded.updated_at
     RETURNING connected_at`,
  )
    .bind(
      account.ig_user_id,
      account.app_user_id,
      account.username,
      account.name,
      account.account_type,
      account.profile_picture_url,
      account.access_token,
      account.token_expires_at,
      account.permissions,
      account.webhooks_subscribed,
      account.connected_at,
      account.updated_at,
    )
    .first<{ connected_at: number }>();
  return { ...account, connected_at: saved?.connected_at ?? account.connected_at };
}

function failStep(event: string, res: CallResult): never {
  log("error", event, { status: res.status, error: res.error });
  throw new ConnectFailure(TRY_AGAIN);
}

/** Instagram answers some calls flat and some as {data: [{…}]}. */
function unwrap<T>(data: unknown): Partial<T> | null {
  const inner = (data as { data?: unknown[] } | null)?.data?.[0];
  return (inner ?? data) as Partial<T> | null;
}

const idString = (id: string | number | undefined) => (id != null ? String(id) : null);

// ── Account ──────────────────────────────────────────────────────────────────

export async function getAccount(env: Env, igUserId: string): Promise<AccountRow | null> {
  return env.DB.prepare("SELECT * FROM accounts WHERE ig_user_id = ?").bind(igUserId).first<AccountRow>();
}

/** The account this request's session was made for, if that connection still exists. */
async function sessionAccount(request: Request, env: Env): Promise<AccountRow | null> {
  const session = await readSession(request, env);
  if (!session) return null;
  const account = await getAccount(env, session.igUserId);
  // A session from before a disconnect must not open a later connection of the same account.
  return account?.connected_at === session.connectedAt ? account : null;
}

async function accountPage(request: Request, env: Env): Promise<Response> {
  const account = await sessionAccount(request, env);
  if (!account) return redirect("/connect", readCookie(request, SESSION_COOKIE) ? [clearCookie(SESSION_COOKIE)] : []);
  return page(`@${account.username}`, accountHtml(account));
}

async function disconnect(request: Request, env: Env, url: URL): Promise<Response> {
  if (!sameOrigin(request, url)) return new Response("forbidden", { status: 403 });
  const account = await sessionAccount(request, env);
  if (account) await forgetAccount(env, account);
  return redirect("/connect?disconnected=1", [clearCookie(SESSION_COOKIE)]);
}

async function forgetAccount(env: Env, account: AccountRow): Promise<void> {
  // Best effort: stop the webhooks before the token is forgotten.
  await callJson(`${GRAPH}/${env.IG_API_VERSION}/me/subscribed_apps?access_token=${enc(account.access_token)}`, { method: "DELETE" });
  await deleteAccount(env, { igUserId: account.ig_user_id });
  log("info", "onboarding.disconnected", { ig_user_id: account.ig_user_id });
}

async function deleteAccount(env: Env, who: { igUserId?: string; appUserId?: string }): Promise<number> {
  const res = await env.DB.prepare("DELETE FROM accounts WHERE ig_user_id = ? OR app_user_id = ?")
    .bind(who.igUserId ?? who.appUserId ?? "", who.appUserId ?? who.igUserId ?? "")
    .run();
  return res.meta.changes ?? 0;
}

// ── Meta's deauthorize and data deletion callbacks ───────────────────────────

async function metaCallback(request: Request, env: Env, url: URL, kind: "deauthorize" | "data_deletion"): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const signed = form?.get("signed_request");
  const payload = typeof signed === "string" ? await parseSignedRequest(signed, env.IG_LOGIN_APP_SECRET!) : null;
  const userId = payload?.user_id != null ? String(payload.user_id) : "";
  if (!userId) {
    log("warn", `onboarding.${kind}_bad_request`, {});
    return Response.json({ error: "invalid signed_request" }, { status: 400 });
  }
  const deleted = await deleteAccount(env, { appUserId: userId });
  log("info", `onboarding.${kind}`, { user_id: userId, deleted });
  if (kind === "deauthorize") return Response.json({ success: true });
  const code = randomToken().slice(0, 16);
  return Response.json({ url: `${url.origin}/connect/deletion?id=${code}`, confirmation_code: code });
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
  const notice = url.searchParams.get("disconnected")
    ? `<p class="notice">Your Instagram account is disconnected and its access token is deleted.</p>`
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
      <p class="small">You need an Instagram professional account (Business or Creator). You can disconnect at any time.</p>
      <a class="button" href="/auth/instagram">Continue with Instagram</a>
      ${signedIn ? `<p class="small"><a href="/account">Already connected? See your account</a></p>` : ""}
    </div>`,
  );
}

function accountHtml(a: AccountRow): string {
  const granted = (a.permissions ?? "").split(",").filter(Boolean);
  const type = a.account_type === "MEDIA_CREATOR" ? "Creator account" : a.account_type === "BUSINESS" ? "Business account" : "Professional account";
  const expires = a.token_expires_at ? new Date(a.token_expires_at).toUTCString().slice(5, 16) : null;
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
        ${expires ? `<dt>Access expires</dt><dd>${esc(expires)}</dd>` : ""}
        <dt>Permissions</dt><dd>${granted.length ? granted.map((p) => `<code>${esc(p)}</code>`).join(" ") : "–"}</dd>
      </dl>
    </div>
    <div class="card">
      <h2>What happens next</h2>
      <p>Pick the Reels to automate and the message each one sends. From then on, Makable DM answers new comments on them:
      one DM per person per Reel, a short public reply, and nothing for spam.</p>
    </div>
    <form method="post" action="/account/disconnect" class="disconnect">
      <button type="submit" class="secondary">Disconnect Instagram</button>
      <span class="small">Deletes your access token and stops all replies.</span>
    </form>`;
}

function deletionStatusPage(url: URL): Response {
  const id = (url.searchParams.get("id") ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return page(
    "Data deletion",
    `<h1>Data deletion</h1>
    <p>${id ? `Request <code>${esc(id)}</code>: ` : ""}the Instagram account and its access token have been deleted from Makable DM.</p>
    <p>For anything else, see our <a href="${DELETION_INFO_URL}">data deletion page</a>.</p>`,
  );
}

function notSetUp(): string {
  return `<h1>Instagram sign-in isn't set up yet</h1>
    <p>This server is missing its Instagram app settings (IG_LOGIN_APP_ID, IG_LOGIN_APP_SECRET and SESSION_SECRET).</p>`;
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
<footer><a href="${PRIVACY_URL}">Privacy policy</a><a href="${DELETION_INFO_URL}">Data deletion</a><a href="mailto:support@makable.tech">support@makable.tech</a></footer>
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
function sameOrigin(request: Request, url: URL): boolean {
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
