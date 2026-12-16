import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { getAccount, parseSignedRequest, readSession, SCOPES, sessionValue } from "../src/onboarding";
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

type Stub = { permissions?: string; subscribe?: boolean; exchangeStatus?: number; meEnvelope?: boolean };
type IgRoute = [match: (url: string) => boolean, answer: (url: string, init: RequestInit | undefined, over: Stub) => Response];

const PROFILE = {
  user_id: IG_ID,
  username: "makable.test",
  name: "Makable <Test>",
  account_type: "MEDIA_CREATOR",
  profile_picture_url: "https://cdn.example/p.jpg",
};

function codeExchange(_url: string, init: RequestInit | undefined, over: Stub) {
  if (over.exchangeStatus) return Response.json({ error_message: "bad code" }, { status: over.exchangeStatus });
  const body = new URLSearchParams(init!.body as string);
  expect(body.get("client_secret")).toBe(env.IG_LOGIN_APP_SECRET);
  expect(body.get("redirect_uri")).toBe(`${ORIGIN}/auth/instagram/callback`);
  expect(body.get("code")).toBe("the-code");
  return Response.json({ data: [{ access_token: "short-token", user_id: APP_USER_ID, permissions: over.permissions ?? SCOPES.join(",") }] });
}

function longLived(url: string) {
  expect(url).toContain("access_token=short-token");
  return Response.json({ access_token: "long-token", token_type: "bearer", expires_in: 5_184_000 });
}

function profile(url: string, _init: RequestInit | undefined, over: Stub) {
  expect(url).toContain("access_token=long-token");
  return Response.json(over.meEnvelope ? { data: [PROFILE] } : PROFILE);
}

function subscribe(_url: string, _init: RequestInit | undefined, over: Stub) {
  return over.subscribe === false ? Response.json({ error: { message: "nope" } }, { status: 400 }) : Response.json({ success: true });
}

const IG_ROUTES: IgRoute[] = [
  [(url) => url === "https://api.instagram.com/oauth/access_token", codeExchange],
  [(url) => url.startsWith("https://graph.instagram.com/access_token?"), longLived],
  [(url) => url.includes("/me?fields="), profile],
  [(url) => url.includes("/me/subscribed_apps"), subscribe],
];

/** Instagram's side of a successful login. */
function stubInstagram(over: Stub = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const route = IG_ROUTES.find(([match]) => match(url));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route[1](url, init, over);
  });
}

/** Start login, then come back to the callback with Instagram's code. */
async function login(params = "code=the-code") {
  const start = await call("/auth/instagram");
  const state = cookieValue(start, "mdm_state")!;
  return call(`/auth/instagram/callback?${params}&state=${state}#_`, { cookie: `mdm_state=${state}` });
}

async function signedRequest(payload: object, secret = env.IG_LOGIN_APP_SECRET!) {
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
    expect(html).toContain("https://makable.tech/makable-dm/privacy");
  });

  it("says it isn't set up without the app settings", async () => {
    const res = await call("/connect", {}, { ...env, IG_LOGIN_APP_ID: "" } as Env);
    expect(res.status).toBe(503);
    expect(await call("/auth/instagram", {}, { ...env, SESSION_SECRET: "" } as Env)).toHaveProperty("status", 503);
  });
});

describe("Instagram login", () => {
  it("sends the owner to Instagram with our scopes and a one-time state", async () => {
    const res = await call("/auth/instagram");
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://www.instagram.com/oauth/authorize");
    expect(to.searchParams.get("client_id")).toBe(env.IG_LOGIN_APP_ID);
    expect(to.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/instagram/callback`);
    expect(to.searchParams.get("response_type")).toBe("code");
    expect(to.searchParams.get("scope")).toBe(SCOPES.join(","));
    const state = to.searchParams.get("state")!;
    expect(cookieValue(res, "mdm_state")).toBe(state);
    expect(await env.TOKENS.get(`oauth_state:${state}`)).toBe("1");
  });

  it("connects: stores the long-lived token and profile, subscribes webhooks, signs in", async () => {
    const spy = stubInstagram();
    const res = await login();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/account");

    const row = await getAccount(env, IG_ID);
    expect(row).toMatchObject({
      app_user_id: APP_USER_ID,
      username: "makable.test",
      account_type: "MEDIA_CREATOR",
      access_token: "long-token",
      permissions: SCOPES.join(","),
      webhooks_subscribed: 1,
    });
    expect(row!.token_expires_at! - Date.now()).toBeGreaterThan(59 * 24 * 3600_000);
    const sub = spy.mock.calls.find((c) => String(c[0]).includes("/me/subscribed_apps"))!;
    expect(String(sub[0])).toContain("subscribed_fields=comments,messages");
    expect(sub[1]?.method).toBe("POST");

    const session = cookieValue(res, "mdm_session")!;
    const page = await call("/account", { cookie: `mdm_session=${session}` });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("@makable.test");
    expect(html).toContain("Makable &lt;Test&gt;"); // escaped
    expect(html).toContain("Creator account");
    expect(html).toContain("instagram_business_manage_messages");
    expect(html).not.toContain("long-token");
  });

  it("still connects when the webhook subscription fails, and says so", async () => {
    stubInstagram({ subscribe: false });
    const res = await login();
    expect((await getAccount(env, IG_ID))?.webhooks_subscribed).toBe(0);
    const html = await (await call("/account", { cookie: `mdm_session=${cookieValue(res, "mdm_session")}` })).text();
    expect(html).toContain("Not on yet");
  });

  it("connects when /me answers in the {data: [...]} form", async () => {
    stubInstagram({ meEnvelope: true });
    const res = await login();
    expect(res.headers.get("location")).toBe("/account");
    expect(await getAccount(env, IG_ID)).toMatchObject({ username: "makable.test", account_type: "MEDIA_CREATOR" });
  });

  it("refuses a callback whose state wasn't issued here", async () => {
    const spy = stubInstagram();
    const res = await call("/auth/instagram/callback?code=the-code&state=forged", { cookie: "mdm_state=forged" });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    expect(await getAccount(env, IG_ID)).toBeNull();
  });

  it("refuses a state used twice", async () => {
    stubInstagram();
    const start = await call("/auth/instagram");
    const state = cookieValue(start, "mdm_state")!;
    const first = await call(`/auth/instagram/callback?code=the-code&state=${state}`, { cookie: `mdm_state=${state}` });
    expect(first.status).toBe(302);
    const again = await call(`/auth/instagram/callback?code=the-code&state=${state}`, { cookie: `mdm_state=${state}` });
    expect(again.status).toBe(400);
  });

  it("changes nothing when the owner cancels on Instagram", async () => {
    const spy = stubInstagram();
    const res = await login("error=access_denied&error_reason=user_denied");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("nothing was changed");
    expect(spy).not.toHaveBeenCalled();
  });

  it("asks again when a permission was turned off", async () => {
    stubInstagram({ permissions: "instagram_business_basic,instagram_business_manage_comments" });
    const res = await login();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("instagram_business_manage_messages");
    expect(await getAccount(env, IG_ID)).toBeNull();
  });

  it("shows an error when the code exchange fails", async () => {
    stubInstagram({ exchangeStatus: 400 });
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
    stubInstagram();
    const session = cookieValue(await login(), "mdm_session")!;
    await login();
    expect((await call("/account", { cookie: `mdm_session=${session}` })).status).toBe(200);
  });

  it("does not let a session from before a disconnect open a later connection", async () => {
    stubInstagram();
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
    const spy = stubInstagram();
    const session = cookieValue(await login(), "mdm_session")!;

    const crossSite = await call("/account/disconnect", { method: "POST", cookie: `mdm_session=${session}`, headers: { origin: "https://evil.test" } });
    expect(crossSite.status).toBe(403);
    expect(await getAccount(env, IG_ID)).not.toBeNull();

    const res = await call("/account/disconnect", { method: "POST", cookie: `mdm_session=${session}`, headers: { origin: ORIGIN } });
    expect(res.headers.get("location")).toBe("/connect?disconnected=1");
    expect(await getAccount(env, IG_ID)).toBeNull();
    const unsubscribe = spy.mock.calls.filter((c) => String(c[0]).includes("/me/subscribed_apps") && c[1]?.method === "DELETE");
    expect(unsubscribe).toHaveLength(1);
  });
});

describe("Meta callbacks", () => {
  it("deauthorize deletes the account named in a valid signed_request", async () => {
    stubInstagram();
    await login();
    const form = new FormData();
    form.set("signed_request", await signedRequest({ algorithm: "HMAC-SHA256", user_id: APP_USER_ID }));
    const res = await call("/auth/instagram/deauthorize", { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(await getAccount(env, IG_ID)).toBeNull();
  });

  it("data deletion answers with a status URL and confirmation code", async () => {
    stubInstagram();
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

  it("ignores a signed_request with a bad signature", async () => {
    stubInstagram();
    await login();
    const form = new FormData();
    form.set("signed_request", await signedRequest({ algorithm: "HMAC-SHA256", user_id: APP_USER_ID }, "wrong-secret"));
    expect((await call("/auth/instagram/deauthorize", { method: "POST", body: form })).status).toBe(400);
    expect(await getAccount(env, IG_ID)).not.toBeNull();
    expect(await parseSignedRequest("garbage", env.IG_LOGIN_APP_SECRET!)).toBeNull();
  });
});
