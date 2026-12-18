import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountToken } from "../src/accounts";
import worker from "../src/index";
import { connectAccount, getAccount, parseSignedRequest, readSession, SCOPES, sessionValue } from "../src/onboarding";
import type { Env } from "../src/types";

const ORIGIN = "https://worker.test";
const IG_ID = "17841400000000001";
const APP_USER_ID = "26000000000000001";

type CallInit = { method?: string; body?: BodyInit; headers?: Record<string, string>; cookie?: string };

async function call(path: string, init: CallInit = {}, e: Env = env) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  const req = new Request(`${ORIGIN}${path}`, { method: init.method, body: init.body, headers, redirect: "manual" });
  return worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, e, createExecutionContext());
}

const setCookies = (res: Response) => res.headers.getSetCookie();
const cookieValue = (res: Response, name: string) =>
  setCookies(res)
    .find((c) => c.startsWith(`${name}=`))
    ?.split(";")[0]
    .slice(name.length + 1);

type Stub = { subscribe?: boolean; exchangeStatus?: number; accounts?: object[]; noBusiness?: boolean; meStatus?: number; secondPage?: object[]; secondPageStatus?: number };
type MetaRoute = [match: (url: string) => boolean, answer: (url: string, init: RequestInit | undefined, over: Stub) => Response];

const GRAPH = "https://graph.facebook.com/v27.0";
const BUSINESS_ID = "900000000000001";
const SECOND = { id: "17841400000000002", username: "second.account" };
const ACCOUNT = { id: IG_ID, username: "makable.test", name: "Makable <Test>", profile_picture_url: "https://cdn.example/p.jpg" };

function codeExchange(url: string, _init: RequestInit | undefined, over: Stub) {
  if (over.exchangeStatus) return Response.json({ error: { message: "bad code" } }, { status: over.exchangeStatus });
  const q = new URL(url).searchParams;
  expect(q.get("client_id")).toBe(env.LOGIN_APP_ID);
  expect(q.get("client_secret")).toBe(env.LOGIN_APP_SECRET);
  expect(q.get("redirect_uri")).toBe(`${ORIGIN}/auth/instagram/callback`);
  expect(q.get("code")).toBe("the-code");
  return Response.json({ access_token: "suat-token", token_type: "bearer" });
}

function me(url: string, _init: RequestInit | undefined, over: Stub) {
  if (over.meStatus) return Response.json({ error: { message: "try later" } }, { status: over.meStatus });
  expect(url).toContain("access_token=suat-token");
  return Response.json(over.noBusiness ? { id: APP_USER_ID } : { id: APP_USER_ID, client_business_id: BUSINESS_ID });
}

function accounts(url: string, _init: RequestInit | undefined, over: Stub) {
  expect(url).toContain("access_token=suat-token");
  if (new URL(url).searchParams.get("after") === "page-2") {
    return over.secondPageStatus ? Response.json({ error: { message: "try later" } }, { status: over.secondPageStatus }) : Response.json({ data: over.secondPage });
  }
  const next = over.secondPage || over.secondPageStatus ? `${url}&after=page-2` : undefined;
  return Response.json({ data: over.accounts ?? [ACCOUNT], paging: { cursors: {}, next } });
}

function subscribe(_url: string, _init: RequestInit | undefined, over: Stub) {
  return over.subscribe === false ? Response.json({ error: { message: "nope" } }, { status: 400 }) : Response.json({ success: true });
}

const META_ROUTES: MetaRoute[] = [
  [(url) => url.startsWith(`${GRAPH}/oauth/access_token?`), codeExchange],
  [(url) => url.startsWith(`${GRAPH}/me?fields=client_business_id`), me],
  [(url) => url.startsWith(`${GRAPH}/me/assigned_instagram_accounts?`), accounts],
  [(url) => /\/\d+\/subscribed_apps/.test(url), subscribe],
];

/** Meta's side of a successful Unified Login. */
function stubMeta(over: Stub = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const route = META_ROUTES.find(([match]) => match(url));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route[1](url, init, over);
  });
}

/** Start login, then come back to the callback with Instagram's code. */
async function login(params = "code=the-code", e: Env = env) {
  const start = await call("/auth/instagram");
  const state = cookieValue(start, "mdm_state")!;
  return call(`/auth/instagram/callback?${params}&state=${state}#_`, { cookie: `mdm_state=${state}` }, e);
}

async function signedRequest(payload: object, secret = env.LOGIN_APP_SECRET!) {
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const body = b64(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))))}.${body}`;
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM accounts").run();
});
afterEach(() => vi.restoreAllMocks());

describe("connect page", () => {
  it("redirects / to /connect and offers Instagram login", async () => {
    expect((await call("/")).headers.get("location")).toBe("/connect");
    const res = await call("/connect");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/auth/instagram"');
    expect(html).toContain("Continue with Instagram");
    expect(html).toContain('href="/privacy"');
  });

  it("says it isn't set up without the app settings", async () => {
    const res = await call("/connect", {}, { ...env, LOGIN_APP_ID: "" } as Env);
    expect(res.status).toBe(503);
    expect((await call("/connect", {}, { ...env, LOGIN_CONFIG_ID: "" } as Env)).status).toBe(503);
    expect((await call("/connect", {}, { ...env, TOKEN_ENC_KEY: "" } as Env)).status).toBe(503); // no token is stored unencrypted
    expect(await call("/auth/instagram", {}, { ...env, SESSION_SECRET: "" } as Env)).toHaveProperty("status", 503);
  });
});

describe("Unified login", () => {
  it("sends the owner to Facebook Login for Business with our configuration and a one-time state", async () => {
    const res = await call("/auth/instagram");
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://www.facebook.com/dialog/oauth");
    expect(to.searchParams.get("client_id")).toBe(env.LOGIN_APP_ID);
    expect(to.searchParams.get("config_id")).toBe(env.LOGIN_CONFIG_ID);
    expect(to.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/instagram/callback`);
    expect(to.searchParams.get("response_type")).toBe("code");
    expect(to.searchParams.get("override_default_response_type")).toBe("true");
    expect(to.searchParams.get("prompt")).toBe("login");
    expect(to.searchParams.has("scope")).toBe(false); // the configuration decides the permissions
    const state = to.searchParams.get("state")!;
    expect(cookieValue(res, "mdm_state")).toBe(state);
    expect(await env.TOKENS.get(`oauth_state:${state}`)).toBe("1");
  });

  it("connects: stores the token, business and account, subscribes webhooks, signs in", async () => {
    const spy = stubMeta();
    const res = await login();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app");

    const row = await getAccount(env, IG_ID);
    expect(row).toMatchObject({
      app_user_id: APP_USER_ID,
      client_business_id: BUSINESS_ID,
      username: "makable.test",
      token_expires_at: null,
      permissions: SCOPES.join(","),
      webhooks_subscribed: 1,
    });
    expect(row!.access_token).toMatch(/^enc:v1:/); // encrypted at rest
    expect(await accountToken(env, IG_ID)).toBe("suat-token");
    const sub = spy.mock.calls.find((c) => String(c[0]).includes("/subscribed_apps"))!;
    expect(String(sub[0])).toContain(`${GRAPH}/${IG_ID}/subscribed_apps?subscribed_fields=comments,messages`);
    expect(sub[1]?.method).toBe("POST");
    expect(spy.mock.calls.every((c) => String(c[0]).startsWith(GRAPH))).toBe(true);

    const session = cookieValue(res, "mdm_session")!;
    const page = await call("/account", { cookie: `mdm_session=${session}` });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("@makable.test");
    expect(html).toContain("Makable &lt;Test&gt;"); // escaped
    expect(html).toContain("instagram_manage_messages");
    expect(html).toContain("Never");
    expect(html).not.toContain("suat-token");
  });

  it("connects every Instagram account the creator shared, signing in to the first", async () => {
    stubMeta({ accounts: [ACCOUNT, SECOND] });
    const res = await login();
    expect(res.headers.get("location")).toBe("/app");
    expect(await getAccount(env, SECOND.id)).toMatchObject({ username: "second.account" });
    expect(await accountToken(env, SECOND.id)).toBe("suat-token");
    const html = await (await call("/account", { cookie: `mdm_session=${cookieValue(res, "mdm_session")}` })).text();
    expect(html).toContain("@makable.test");
    expect(html).toContain("Also disconnects @second.account");
  });

  it("connects accounts from later pages of Meta's list", async () => {
    const spy = stubMeta({ secondPage: [SECOND] });
    await login();
    expect(await getAccount(env, IG_ID)).not.toBeNull();
    expect(await getAccount(env, SECOND.id)).toMatchObject({ username: "second.account", webhooks_subscribed: 1 });
    expect(spy.mock.calls.filter((c) => String(c[0]).includes("/assigned_instagram_accounts"))).toHaveLength(2);
  });

  it("connects nothing when a later page fails", async () => {
    stubMeta({ secondPageStatus: 500 });
    expect((await login()).status).toBe(502);
    expect(await getAccount(env, IG_ID)).toBeNull();
  });

  it("fails without the ID Meta's callbacks use, and keeps the one already stored", async () => {
    stubMeta({ meStatus: 500 });
    const res = await login();
    expect(res.status).toBe(502);
    expect(cookieValue(res, "mdm_session")).toBeUndefined();
    expect(await getAccount(env, IG_ID)).toBeNull();

    vi.restoreAllMocks();
    stubMeta();
    await login();
    vi.restoreAllMocks();
    stubMeta({ meStatus: 500 });
    await login();
    expect(await getAccount(env, IG_ID)).toMatchObject({ app_user_id: APP_USER_ID });
  });

  it("saves the accounts in one transaction, so a failed write leaves no token behind", async () => {
    stubMeta({ accounts: [ACCOUNT, SECOND] });
    const batch = vi.fn().mockRejectedValue(new Error("db down"));
    const broken = { ...env, DB: { prepare: (sql: string) => env.DB.prepare(sql), batch } } as unknown as Env;
    await expect(connectAccount(broken, { code: "the-code", redirectUri: `${ORIGIN}/auth/instagram/callback` })).rejects.toThrow("db down");
    expect(batch.mock.calls[0][0]).toHaveLength(2);
    expect(await getAccount(env, IG_ID)).toBeNull();
    expect(await getAccount(env, SECOND.id)).toBeNull();
  });

  it("asks again when no Instagram account was shared", async () => {
    stubMeta({ accounts: [] });
    const res = await login();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("No Instagram account was shared");
    expect(cookieValue(res, "mdm_session")).toBeUndefined();
  });

  it("still connects when the business ID can't be read", async () => {
    stubMeta({ noBusiness: true });
    await login();
    expect(await getAccount(env, IG_ID)).toMatchObject({ client_business_id: null });
    expect(await accountToken(env, IG_ID)).toBe("suat-token");
  });

  it("lifts a token pause on connecting again, and no other pause", async () => {
    stubMeta({ accounts: [ACCOUNT, SECOND] });
    await login();
    await env.DB.prepare("UPDATE accounts SET paused_at = 5, paused_by = 'token', pause_reason = 'auth:190' WHERE ig_user_id = ?").bind(IG_ID).run();
    await env.DB.prepare("UPDATE accounts SET paused_at = 5, paused_by = 'operator' WHERE ig_user_id = ?").bind(SECOND.id).run();
    await login();
    expect(await getAccount(env, IG_ID)).toMatchObject({ paused_at: null, paused_by: null, pause_reason: null });
    expect(await getAccount(env, SECOND.id)).toMatchObject({ paused_at: 5, paused_by: "operator" });
  });

  it("still connects when the webhook subscription fails, and says so", async () => {
    stubMeta({ subscribe: false });
    const res = await login();
    expect((await getAccount(env, IG_ID))?.webhooks_subscribed).toBe(0);
    const html = await (await call("/account", { cookie: `mdm_session=${cookieValue(res, "mdm_session")}` })).text();
    expect(html).toContain("Not on yet");
  });

  it("refuses a callback whose state wasn't issued here", async () => {
    const spy = stubMeta();
    const res = await call("/auth/instagram/callback?code=the-code&state=forged", { cookie: "mdm_state=forged" });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    expect(await getAccount(env, IG_ID)).toBeNull();
  });

  it("refuses a state used twice", async () => {
    stubMeta();
    const start = await call("/auth/instagram");
    const state = cookieValue(start, "mdm_state")!;
    const first = await call(`/auth/instagram/callback?code=the-code&state=${state}`, { cookie: `mdm_state=${state}` });
    expect(first.status).toBe(302);
    const again = await call(`/auth/instagram/callback?code=the-code&state=${state}`, { cookie: `mdm_state=${state}` });
    expect(again.status).toBe(400);
  });

  it("changes nothing when the owner cancels on Instagram", async () => {
    const spy = stubMeta();
    const res = await login("error=access_denied&error_reason=user_denied");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("nothing was changed");
    expect(spy).not.toHaveBeenCalled();
  });

  it("shows an error when the code exchange fails", async () => {
    stubMeta({ exchangeStatus: 400 });
    const res = await login();
    expect(res.status).toBe(502);
    expect(cookieValue(res, "mdm_session")).toBeUndefined();
  });
});

describe("account session", () => {
  it("sends visitors without a valid session to /connect", async () => {
    expect((await call("/account")).headers.get("location")).toBe("/connect");
    const forged = `${IG_ID}.${Math.floor(Date.now() / 1000) + 3600}.AAAA`;
    expect((await call("/account", { cookie: `mdm_session=${forged}` })).headers.get("location")).toBe("/connect");
  });

  it("expires sessions", async () => {
    const value = await sessionValue(env, { ig_user_id: IG_ID, connected_at: 1 }, Date.now() - 31 * 24 * 3600_000);
    const req = new Request(`${ORIGIN}/account`, { headers: { cookie: `mdm_session=${value}` } });
    expect(await readSession(req, env)).toBeNull();
  });

  it("keeps the session when the account connects again without disconnecting", async () => {
    stubMeta();
    const session = cookieValue(await login(), "mdm_session")!;
    await login();
    expect((await call("/account", { cookie: `mdm_session=${session}` })).status).toBe(200);
  });

  it("does not let a session from before a disconnect open a later connection", async () => {
    stubMeta();
    const old = cookieValue(await login(), "mdm_session")!;
    await call("/account/disconnect", { method: "POST", cookie: `mdm_session=${old}`, headers: { origin: ORIGIN } });
    await new Promise((r) => setTimeout(r, 5));
    const fresh = cookieValue(await login(), "mdm_session")!;

    expect((await call("/account", { cookie: `mdm_session=${old}` })).headers.get("location")).toBe("/connect");
    const stale = await call("/account/disconnect", { method: "POST", cookie: `mdm_session=${old}`, headers: { origin: ORIGIN } });
    expect(stale.status).toBe(302);
    expect(await getAccount(env, IG_ID)).not.toBeNull();
    expect((await call("/account", { cookie: `mdm_session=${fresh}` })).status).toBe(200);
  });

  it("disconnects: deletes the account and its token, from our own page only", async () => {
    const spy = stubMeta();
    const session = cookieValue(await login(), "mdm_session")!;

    const crossSite = await call("/account/disconnect", { method: "POST", cookie: `mdm_session=${session}`, headers: { origin: "https://evil.test" } });
    expect(crossSite.status).toBe(403);
    expect(await getAccount(env, IG_ID)).not.toBeNull();

    const res = await call("/account/disconnect", { method: "POST", cookie: `mdm_session=${session}`, headers: { origin: ORIGIN } });
    expect(res.headers.get("location")).toBe("/connect?disconnected=1");
    expect(await getAccount(env, IG_ID)).toBeNull();
    const unsubscribe = spy.mock.calls.filter((c) => String(c[0]).includes("/subscribed_apps") && c[1]?.method === "DELETE");
    expect(unsubscribe).toHaveLength(1);
    expect(String(unsubscribe[0][0])).toContain(`${GRAPH}/${IG_ID}/subscribed_apps?`);
  });

  it("still shows and disconnects an account that a later login didn't share again", async () => {
    stubMeta({ accounts: [ACCOUNT, SECOND] });
    await login();
    await env.DB.prepare("UPDATE accounts SET access_token = 'older-token' WHERE ig_user_id = ?").bind(SECOND.id).run();
    vi.restoreAllMocks();
    const spy = stubMeta();
    const cookie = `mdm_session=${cookieValue(await login(), "mdm_session")}`;

    expect(await (await call("/account", { cookie })).text()).toContain("Also disconnects @second.account");
    await call("/account/disconnect", { method: "POST", cookie, headers: { origin: ORIGIN } });
    expect(await getAccount(env, SECOND.id)).toBeNull();
    const unsubscribed = spy.mock.calls.filter((c) => c[1]?.method === "DELETE").map((c) => String(c[0]));
    expect(unsubscribed).toContain(`${GRAPH}/${SECOND.id}/subscribed_apps?access_token=older-token`);
  });

  it("disconnects every account that shares the token, and no other", async () => {
    const spy = stubMeta({ accounts: [ACCOUNT, SECOND] });
    const session = cookieValue(await login(), "mdm_session")!;
    await env.DB.prepare(
      "INSERT INTO accounts (ig_user_id, username, access_token, connected_at, updated_at) VALUES ('17841400000000003', 'someone.else', 'other-token', 1, 1)",
    ).run();

    await call("/account/disconnect", { method: "POST", cookie: `mdm_session=${session}`, headers: { origin: ORIGIN } });
    const left = await env.DB.prepare("SELECT username FROM accounts").all();
    expect(left.results).toEqual([{ username: "someone.else" }]);
    const unsubscribed = spy.mock.calls.filter((c) => c[1]?.method === "DELETE").map((c) => new URL(String(c[0])).pathname);
    expect(unsubscribed.sort()).toEqual([`/v27.0/${IG_ID}/subscribed_apps`, `/v27.0/${SECOND.id}/subscribed_apps`]);
  });
});

describe("the server's own account, connected again after a disconnect", () => {
  const own = { ...env, IG_USER_ID: IG_ID };
  const disconnected = (detail: string | null) =>
    env.DB.prepare("INSERT INTO audit_log (ig_user_id, actor, action, detail, at) VALUES (?, 'creator', 'disconnected', ?, 1)").bind(IG_ID, detail).run();
  /** Logs in and returns the pause of the account, which must be saved. */
  async function pauseAfterLogin() {
    const res = await login(undefined, own);
    expect(res.headers.get("location")).toBe("/app");
    const row = await getAccount(env, IG_ID);
    expect(row).not.toBeNull();
    return { by: row!.paused_by, paused: row!.paused_at !== null };
  }
  beforeEach(() => env.DB.prepare("DELETE FROM audit_log").run());

  it.each([['"creator"', "creator"], ['"operator"', "operator"], [null, null]])("has the pause it had (%s)", async (detail, by) => {
    stubMeta();
    await disconnected(detail);
    expect(await pauseAfterLogin()).toEqual({ by, paused: by !== null });
  });

  it("isn't paused once someone resumed, nor by logging in again", async () => {
    stubMeta();
    await disconnected('"creator"');
    expect(await pauseAfterLogin()).toEqual({ by: "creator", paused: true });
    await env.DB.prepare("UPDATE accounts SET paused_at = NULL, paused_by = NULL, connected_at = 1").run();
    expect(await pauseAfterLogin()).toEqual({ by: null, paused: false });
    await env.DB.prepare("DELETE FROM accounts").run();
    await env.DB.prepare("INSERT INTO audit_log (ig_user_id, actor, action, detail, at) VALUES (?, 'operator', 'resume', ?, 2)").bind(IG_ID, '"creator"').run();
    expect(await pauseAfterLogin()).toEqual({ by: null, paused: false });
  });

  it("is told before a disconnect that its Reels stay, and other accounts that theirs are deleted", async () => {
    stubMeta();
    const cookie = `mdm_session=${cookieValue(await login(), "mdm_session")}`;
    const note = async (e: Env) => (await call("/account", { cookie }, e)).text();
    expect(await note(env)).toContain("Deletes your access token, your imported Reels and your settings.");
    expect(await note(own)).toContain("Deletes your access token and your settings. @makable.test is this server's own account");
    await env.DB.prepare(
      "INSERT INTO accounts (ig_user_id, app_user_id, username, access_token, connected_at, updated_at) SELECT ?, app_user_id, ?, access_token, 1, 1 FROM accounts",
    )
      .bind(SECOND.id, SECOND.username)
      .run();
    expect(await note(own)).toContain("the imported Reels of @second.account. @makable.test is this server's own account");
    expect(await note({ ...env, IG_USER_ID: SECOND.id })).toContain("the imported Reels of @makable.test. @second.account is this server's own account");
  });
});

describe("Meta callbacks", () => {
  it("deauthorize deletes the account named in a valid signed_request", async () => {
    stubMeta();
    await login();
    const form = new FormData();
    form.set("signed_request", await signedRequest({ algorithm: "HMAC-SHA256", user_id: APP_USER_ID }));
    const res = await call("/auth/instagram/deauthorize", { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(await getAccount(env, IG_ID)).toBeNull();
  });

  it("data deletion answers with a status URL and confirmation code", async () => {
    stubMeta();
    await login();
    const form = new FormData();
    form.set("signed_request", await signedRequest({ algorithm: "HMAC-SHA256", user_id: APP_USER_ID }));
    const res = await call("/auth/instagram/data-deletion", { method: "POST", body: form });
    const data = (await res.json()) as { url: string; confirmation_code: string };
    expect(data.confirmation_code).toMatch(/^[\w-]{16}$/);
    expect(data.url).toBe(`${ORIGIN}/connect/deletion?id=${data.confirmation_code}`);
    expect(await getAccount(env, IG_ID)).toBeNull();
    expect((await call(new URL(data.url).pathname + new URL(data.url).search)).status).toBe(200);
  });

  it("raises an alert when no account matches the ID Meta sent", async () => {
    stubMeta();
    await login();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const form = new FormData();
    form.set("signed_request", await signedRequest({ algorithm: "HMAC-SHA256", user_id: "999" }));
    expect((await call("/auth/instagram/data-deletion", { method: "POST", body: form })).status).toBe(200);
    expect(errors.mock.calls.flat().join()).toContain("onboarding.callback_unmatched");
    expect(await getAccount(env, IG_ID)).not.toBeNull();
  });

  it("ignores a signed_request with a bad signature", async () => {
    stubMeta();
    await login();
    const form = new FormData();
    form.set("signed_request", await signedRequest({ algorithm: "HMAC-SHA256", user_id: APP_USER_ID }, "wrong-secret"));
    expect((await call("/auth/instagram/deauthorize", { method: "POST", body: form })).status).toBe(400);
    expect(await getAccount(env, IG_ID)).not.toBeNull();
    expect(await parseSignedRequest("garbage", env.LOGIN_APP_SECRET!)).toBeNull();
  });
});
