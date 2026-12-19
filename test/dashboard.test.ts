import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAccount } from "../src/accounts";
import { resume } from "../src/admin";
import { analyzeReel } from "../src/analyze";
import type { ApiActivity, ApiAdmin, ApiMe, ApiReel, ApiReelDetail } from "../src/api-types";
import { handleApp } from "../src/app-shell";
import { handleComments } from "../src/consumer";
import { buildSummary, reconcile, sweep } from "../src/cron";
import { ANALYSES_PER_DAY, dmText, ROUTES } from "../src/dashboard";
import { discoverForConnectedAccounts, importReels } from "../src/discover";
import { buildGemmaRequest, validateReply } from "../src/generate";
import worker from "../src/index";
import { PAUSED_KEY } from "../src/instagram";
import { getAccount, sessionValue } from "../src/onboarding";
import { dmBudgetLeft } from "../src/ratelimit";
import { handleReplies } from "../src/replies";
import type { CommentMessage, Env } from "../src/types";
import { DEFAULT_VOICE } from "../src/voice";
import { resetReelCache } from "../src/webhook";
import { addReel, callsTo, commentRow, gemEnv, sign, stubFetch } from "./helpers";

const ORIGIN = "https://worker.test";
const A = "17841400000000001";
const B = "17841400000000002";
const OWN = env.IG_USER_ID;

type Init = { as?: string; body?: unknown; origin?: string | null };

async function addAccount(id: string, over: { app_user_id?: string } = {}) {
  await env.DB.prepare(
    `INSERT INTO accounts (ig_user_id, app_user_id, username, access_token, webhooks_subscribed, connected_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 1000, 1000)`,
  )
    .bind(id, over.app_user_id ?? `app-${id}`, `user.${id.slice(-1)}`, `token-${id}`)
    .run();
}

async function call(method: string, path: string, init: Init = {}, e: Env = env) {
  const headers = new Headers();
  if (init.origin !== null) headers.set("origin", init.origin ?? ORIGIN);
  if (init.as) headers.set("cookie", `mdm_session=${await sessionValue(env, { ig_user_id: init.as, connected_at: 1000 })}`);
  const body = init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body);
  const req = new Request(`${ORIGIN}${path}`, { method, headers, body });
  return worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, e, createExecutionContext());
}

async function ok<T>(method: string, path: string, init: Init, e: Env = env): Promise<T> {
  const res = await call(method, path, init, e);
  const data = await res.json();
  expect(res.ok, JSON.stringify(data)).toBe(true);
  return data as T;
}

async function reelOf(owner: string | null, id: string) {
  await addReel(id);
  await env.DB.prepare("UPDATE reels SET ig_user_id = ?, dm_template = '', keywords = '[]', posted_at = ? WHERE media_id = ?").bind(owner, Date.now(), id).run();
}

async function addComment(id: string, mediaId: string, over: Record<string, unknown> = {}) {
  const row = { user_id: "u1", username: "fan", text: "link plz", commented_at: Date.now(), dm_status: "pending", reply_status: "pending", updated_at: Date.now(), ...over };
  await env.DB.prepare(`INSERT INTO comments (comment_id, media_id, ${Object.keys(row).join(", ")}) VALUES (?, ?, ${Object.keys(row).map(() => "?").join(", ")})`)
    .bind(id, mediaId, ...Object.values(row))
    .run();
}

const reel = (id: string) => env.DB.prepare("SELECT * FROM reels WHERE media_id = ?").bind(id).first<Record<string, unknown>>();

const comment = (over: Partial<CommentMessage> = {}): CommentMessage => ({
  comment_id: "c1", media_id: "own-reel", user_id: "u1", username: "fan", text: "link plz", ts: Date.now(), ...over,
});

async function consume(msg: CommentMessage, e: Env = gemEnv()) {
  const batch = createMessageBatch<CommentMessage>("comments-in", [{ id: "m", timestamp: new Date(), attempts: 1, body: msg }]);
  const ctx = createExecutionContext();
  await handleComments(batch, e);
  return getQueueResult(batch, ctx);
}

beforeEach(async () => {
  for (const t of ["comments", "reels", "ctas", "accounts", "audit_log", "dm_recipients", "daily_usage"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.TOKENS.delete(PAUSED_KEY);
  resetReelCache();
  await addAccount(A);
  await addAccount(B);
  await addAccount(OWN);
  await reelOf(A, "reel-a");
  await reelOf(B, "reel-b");
  await reelOf(null, "own-reel");
});
afterEach(() => void vi.restoreAllMocks());

describe("access", () => {
  const all = Object.keys(ROUTES).map((r) => r.split(" "));

  it.each(all)("%s %s needs a session", async (method, path) => {
    expect((await call(method, `/api${path.replace(":id", "reel-a")}`)).status).toBe(401);
  });

  it.each(all.filter(([m]) => m !== "GET"))("%s %s refuses other sites", async (method, path) => {
    const url = `/api${path.replace(":id", "reel-a")}`;
    expect((await call(method, url, { as: A, origin: "https://evil.test" })).status).toBe(403);
    expect((await call(method, url, { as: A, origin: null })).status).toBe(403);
  });

  it.each(all)("%s %s as account A shows and changes nothing of B", async (method, path) => {
    stubFetch(() => Response.json({ data: [] }));
    await addComment("c-b", "reel-b", { username: "secret.fan" });
    const before = await reel("reel-b");
    // Valid bodies, so only the ownership check can refuse them.
    const bodies: Record<string, unknown> = {
      "POST /switch": { id: B },
      "PUT /settings": { dm_per_hour: 5 },
      "PATCH /reels/:id": { automation_on: false, script: "mine now" },
      "PUT /reels/:id/cta": { enabled: true, dm_message: "hijack", dm_link: "https://evil.example" },
    };
    const id = path.startsWith("/admin") ? B : "reel-b";
    const body = method === "GET" ? undefined : (bodies[`${method} ${path}`] ?? {});
    const res = await call(method, `/api${path.replace(":id", id)}`, { as: A, body }, gemEnv());
    if (/:id|^\/admin|^\/switch$/.test(path)) expect(res.status).toBe(404);
    const text = await res.text();
    for (const secret of ["reel-b", "user.2", "secret.fan", B]) expect(text).not.toContain(secret);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await reel("reel-b")).toEqual(before);
    expect(await getAccount(env, B)).toMatchObject({ dm_per_hour: null, paused_at: null });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ctas").first("n")).toBe(0);
  });

  it("never sends a token to the browser", async () => {
    for (const path of ["/api/me", "/api/admin", "/api/reels"]) expect(await (await call("GET", path, { as: OWN })).text()).not.toContain("token-1784");
  });

  it("shows Reels without an owner to the server's own account only", async () => {
    const ids = async (as: string) => (await ok<{ reels: ApiReel[] }>("GET", "/api/reels", { as })).reels.map((r) => r.id);
    expect(await ids(OWN)).toEqual(["own-reel"]);
    expect(await ids(A)).toEqual(["reel-a"]);
  });
});

describe("account", () => {
  it("says what is live", async () => {
    expect(await ok<ApiMe>("GET", "/api/me", { as: A })).toMatchObject({ operator: false, live: true, settings: { voice: null, voice_default: { forms: "neutral" }, paused_by: null } });
    expect(await ok<ApiMe>("GET", "/api/me", { as: OWN })).toMatchObject({ operator: true, live: true, settings: { voice_default: { forms: "masculine" } } });
  });

  it("switches only within the connection", async () => {
    const C = "17841400000000003";
    await addAccount(C, { app_user_id: `app-${A}` });
    expect((await ok<ApiMe>("GET", "/api/me", { as: A })).others.map((o) => o.id)).toEqual([C]);
    const res = await call("POST", "/api/switch", { as: A, body: { id: C } });
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const me = await worker.fetch(new Request(`${ORIGIN}/api/me`, { headers: { cookie } }) as Request<unknown, IncomingRequestCfProperties>, env, createExecutionContext());
    expect(((await me.json()) as ApiMe).account.id).toBe(C);
  });

  it("saves settings, and refuses bad ones", async () => {
    const voice = { ...DEFAULT_VOICE, forms: "feminine", examples: [{ comment: "nice", reply: "Thank you yaar" }] };
    await ok("PUT", "/api/settings", { as: A, body: { voice, dm_per_hour: 50 } });
    expect((await ok<ApiMe>("GET", "/api/me", { as: A })).settings).toMatchObject({ voice, dm_per_hour: 50 });
    for (const body of [{}, { dm_per_hour: -1 }, { dm_per_hour: 100_000 }, { dm_per_hour: "5" }, { voice: null }, { voice: { ...voice, forms: "x" } }, { voice: { ...voice, tone: " " } }, { voice: { ...voice, examples: [null] } }]) {
      expect((await call("PUT", "/api/settings", { as: A, body })).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("lets a creator pause and resume, but not lift the operator's pause", async () => {
    const pausedBy = async () => (await ok<ApiMe>("GET", "/api/me", { as: A })).settings.paused_by;
    await ok("POST", "/api/pause", { as: A });
    expect(await pausedBy()).toBe("creator");
    await ok("POST", "/api/resume", { as: A });
    expect(await pausedBy()).toBeNull();
    await ok("POST", `/api/admin/accounts/${A}/pause`, { as: OWN });
    expect((await call("POST", "/api/resume", { as: A })).status).toBe(409);
    expect(await pausedBy()).toBe("operator");
    await ok("POST", `/api/admin/accounts/${A}/resume`, { as: OWN });
    expect(await pausedBy()).toBeNull();
  });

  it("counts DMs by when they were sent, not by later changes to the comment", async () => {
    const now = Date.now();
    await addComment("old", "own-reel", { dm_status: "sent", dm_sent_at: now - 25 * 3600_000, updated_at: now });
    await addComment("new", "own-reel", { dm_status: "sent", dm_sent_at: now - 3600_000 * 2 });
    expect((await ok<ApiAdmin>("GET", "/api/admin", { as: OWN })).stats.dms_sent).toBe(1);
  });

  it("gives the operator every account, and the kill switch", async () => {
    const admin = await ok<ApiAdmin>("GET", "/api/admin", { as: OWN });
    expect(Object.fromEntries(admin.accounts.map((a) => [a.id, a.reels]))).toEqual({ [A]: 1, [B]: 1, [OWN]: 1 });
    await ok("POST", "/api/admin/pause", { as: OWN });
    expect(await env.TOKENS.get(PAUSED_KEY)).not.toBeNull();
    await ok("POST", "/api/admin/resume", { as: OWN });
    expect(await env.TOKENS.get(PAUSED_KEY)).toBeNull();
  });
});

describe("a Reel", () => {
  const cta = { offer: "Notion course", intent: "People who want it", example_phrases: ["COURSE", "course link"], dm_message: "Here you go!", dm_link: "https://example.com/c", enabled: true };

  it("turns a detected CTA into the DM the consumer sends", async () => {
    await env.DB.prepare("INSERT INTO ctas (media_id, source, offer, updated_at) VALUES ('reel-a', 'detected', 'course', 1)").run();
    expect((await ok<ApiReelDetail>("GET", "/api/reels/reel-a", { as: A })).reel.cta).toBe("detected");
    const saved = await ok<ApiReelDetail>("PUT", "/api/reels/reel-a/cta", { as: A, body: cta });
    expect(saved).toMatchObject({ reel: { cta: "on" }, cta: { ...cta, source: "edited" } });
    expect(await reel("reel-a")).toMatchObject({ dm_template: "Here you go!\nhttps://example.com/c", keywords: '["COURSE","course link"]' });

    const off = await ok<ApiReelDetail>("PUT", "/api/reels/reel-a/cta", { as: A, body: { ...cta, enabled: false } });
    expect(off).toMatchObject({ reel: { cta: "off" }, cta: { enabled: false, dm_message: "Here you go!" } });
    expect((await reel("reel-a"))!.dm_template).toBe("");
  });

  it("refuses a CTA that can't be sent", async () => {
    for (const bad of [{ dm_message: " " }, { dm_link: "example.com" }, { dm_link: "javascript:alert(1)" }, { dm_message: "x".repeat(990) }, { example_phrases: "COURSE" }, { example_phrases: [1] }, { enabled: "yes" }]) {
      expect((await call("PUT", "/api/reels/reel-a/cta", { as: A, body: { ...cta, ...bad } })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await reel("reel-a"))!.dm_template).toBe("");
  });

  it("shows a DM that was set through the admin API", async () => {
    await env.DB.prepare("UPDATE reels SET dm_template = 'Old text https://x.example' WHERE media_id = 'own-reel'").run();
    expect((await ok<ApiReelDetail>("GET", "/api/reels/own-reel", { as: OWN })).cta).toMatchObject({ enabled: true, dm_message: "Old text https://x.example" });
  });

  it("doesn't repeat a link that is already in the message", () => {
    expect(dmText("Go to https://x.example now", "https://x.example")).toBe("Go to https://x.example now");
    expect(dmText("Hi", "")).toBe("Hi");
  });

  it("saves reply settings and the creator's own script", async () => {
    const body = { automation_on: false, reply_rate: 0.5, max_thread_replies: 2, faq: "Price: free", script: "What I say" };
    const d = await ok<ApiReelDetail>("PATCH", "/api/reels/reel-a", { as: A, body });
    expect(d.reel).toMatchObject({ ...body, script_source: "manual" });
    for (const bad of [{}, { reply_rate: 2 }, { max_thread_replies: 0 }, { script: "" }, { script: "x".repeat(4001) }, { automation_on: 1 }]) {
      expect((await call("PATCH", "/api/reels/reel-a", { as: A, body: bad })).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("analyses a pasted script when that is what we were waiting for", async () => {
    await env.DB.prepare("UPDATE reels SET analysis_status = 'needs_input' WHERE media_id = 'reel-a'").run();
    const d = await ok<ApiReelDetail>("PATCH", "/api/reels/reel-a", { as: A, body: { script: "What I say" } }, gemEnv());
    expect(d.reel.status).toBe("queued");
  });

  const analysedSoFar = (used: number) =>
    env.DB.prepare("INSERT INTO daily_usage (ig_user_id, what, day, used) VALUES (?, 'analyses', ?, ?) ON CONFLICT(ig_user_id, what, day) DO UPDATE SET used = excluded.used")
      .bind(A, new Date().toISOString().slice(0, 10), used)
      .run();

  it("counts a pasted script's analysis toward the daily limit, and other script edits not", async () => {
    await analysedSoFar(ANALYSES_PER_DAY);
    await ok("PATCH", "/api/reels/reel-a", { as: A, body: { script: "An edit" } }, gemEnv());
    await env.DB.prepare("UPDATE reels SET analysis_status = 'failed' WHERE media_id = 'reel-a'").run();
    expect((await call("PATCH", "/api/reels/reel-a", { as: A, body: { script: "What I say" } }, gemEnv())).status).toBe(429);
    expect(await reel("reel-a")).toMatchObject({ script: "An edit", analysis_status: "failed" });
    await analysedSoFar(1);
    await ok("PATCH", "/api/reels/reel-a", { as: A, body: { script: "What I say" } }, gemEnv());
    expect(await env.DB.prepare("SELECT used FROM daily_usage").first("used")).toBe(2);
  });

  it("analyses on request, once at a time and up to a daily limit", async () => {
    expect((await call("POST", "/api/reels/reel-a/analyze", { as: A }, gemEnv())).status).toBe(202);
    expect((await call("POST", "/api/reels/reel-a/analyze", { as: A }, gemEnv())).status).toBe(409);
    await env.DB.prepare("UPDATE reels SET analysis_status = 'failed' WHERE media_id = 'reel-a'").run();
    await analysedSoFar(ANALYSES_PER_DAY);
    expect((await call("POST", "/api/reels/reel-a/analyze", { as: A }, gemEnv())).status).toBe(429);
  });

  it("pages through comments, also when many share a timestamp", async () => {
    const at = Date.now();
    for (let i = 0; i < 65; i++) await addComment(`c${String(i).padStart(3, "0")}`, "reel-a", { commented_at: at - Math.floor(i / 40), dm_status: i % 2 ? "sent" : "skipped" });
    const seen: string[] = [];
    let next: string | null = "";
    while (next !== null) {
      const page: ApiActivity = await ok("GET", `/api/reels/reel-a/comments${next && `?before=${next}`}`, { as: A });
      seen.push(...page.comments.map((c) => c.id));
      next = page.next;
    }
    expect(seen).toHaveLength(65);
    expect(new Set(seen).size).toBe(65);
    const dms = await ok<ApiActivity>("GET", "/api/reels/reel-a/comments?filter=dm", { as: A });
    expect(dms.comments.every((c) => c.dm_status === "sent")).toBe(true);
    expect((await ok<{ reels: ApiReel[] }>("GET", "/api/reels", { as: A })).reels[0]).toMatchObject({ comments: 65, dms: 32 });
  });
});

describe("connected creators' Reels", () => {
  const media = { id: "new-reel", caption: "Comment COURSE", media_product_type: "REELS", timestamp: new Date().toISOString(), thumbnail_url: "https://cdn.example/t.jpg" };

  it("are imported with their own token, with automation off", async () => {
    await env.DB.prepare("DELETE FROM accounts WHERE ig_user_id = ?").bind(B).run();
    const spy = stubFetch(() => Response.json({ data: [media] }));
    await discoverForConnectedAccounts(env, Date.now());
    expect(await reel("new-reel")).toMatchObject({ ig_user_id: A, enabled: 0 });
    expect(spy).toHaveBeenCalledTimes(1); // not for the server's own account
    expect(String(spy.mock.calls[0][0])).toContain(`graph.facebook.com/v27.0/${A}/media`);
    expect((spy.mock.calls[0][1]!.headers as Record<string, string>).authorization).toBe(`Bearer token-${A}`);
  });

  it("says so when Instagram can't be read, instead of finding nothing", async () => {
    stubFetch(() => Response.json({ error: { code: 190, message: "expired" } }, { status: 400 }));
    expect((await call("POST", "/api/reels/import", { as: A })).status).toBe(502);
    stubFetch(() => Response.json({ data: [] }));
    expect(await ok("POST", "/api/reels/import", { as: A })).toEqual({ added: 0 });
  });

  it("aren't added once the creator has disconnected, even by an import that had started", async () => {
    stubFetch(async () => {
      await env.DB.prepare("DELETE FROM accounts WHERE ig_user_id = ?").bind(A).run();
      return Response.json({ data: [media] });
    });
    expect(await importReels(gemEnv(), A, Date.now())).toEqual({ added: [], queued: [] });
    expect(await reel("new-reel")).toBeNull();
  });

  it("are analysed with their own token, and never through the fallbacks", async () => {
    await env.DB.prepare("UPDATE reels SET analysis_status = 'queued', analysis_next_at = 0 WHERE media_id = 'reel-a'").run();
    const spy = stubFetch((url) => {
      if (url.includes("graph.facebook.com")) return Response.json({ id: "reel-a", permalink: "https://www.instagram.com/reel/a/" }); // no media_url
      throw new Error(`unexpected ${url}`);
    });
    await analyzeReel(gemEnv({ REEL_FALLBACKS_ENABLED: "true", SUPADATA_API_KEY: "s", DOWNLOADER_URL: "https://dl.example", DOWNLOADER_TOKEN: "t" }), "reel-a");
    expect((await reel("reel-a"))!.analysis_status).toBe("needs_input");
    expect((spy.mock.calls[0][1]!.headers as Record<string, string>).authorization).toBe(`Bearer token-${A}`);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("are answered with their own token, never the server's", async () => {
    await env.DB.prepare("UPDATE reels SET dm_template = 'A link', enabled = 1 WHERE media_id = 'reel-a'").run();
    await env.TOKENS.put("ig_token", "own-token");

    // A delivery signed by the server's own app says nothing about them,
    const send = vi.spyOn(env.COMMENTS_Q, "sendBatch");
    const payload = JSON.stringify({ object: "instagram", entry: [{ id: A, time: Date.now() / 1000, changes: [{ field: "comments", value: { id: "cx", text: "link", from: { id: "u1" }, media: { id: "reel-a" } } }] }] });
    const hook = new Request(`${ORIGIN}/webhook`, { method: "POST", body: payload, headers: { "x-hub-signature-256": await sign(payload) } });
    expect((await worker.fetch(hook as Request<unknown, IncomingRequestCfProperties>, env, createExecutionContext())).status).toBe(200);
    expect(send).not.toHaveBeenCalled();

    // and the consumer and the sweep work as the owner.
    const spy = stubFetch(() => Response.json({ data: [] }));
    await consume(comment({ media_id: "reel-a" }), gemEnv({ DRY_RUN: "false" }));
    expect(await commentRow("c1")).toMatchObject({ dm_status: "sent" });
    await sweep(env, Date.now());
    const token = (part: string) => callsTo(spy, part).map((c) => new Headers((c[1] as RequestInit).headers).get("authorization"));
    expect(token("/messages")).toEqual([`Bearer token-${A}`]);
    expect(token("reel-a/comments")).toEqual([`Bearer token-${A}`]);
    expect(token("own-reel/comments")).toEqual(["Bearer own-token"]);
  });

  it("are deleted with everything else when the creator disconnects, and nobody else's are", async () => {
    stubFetch(() => Response.json({ success: true }));
    await addComment("c-a", "reel-a");
    await addComment("c-b", "reel-b");
    await ok("PUT", "/api/reels/reel-a/cta", { as: A, body: { enabled: false } });
    await call("POST", "/account/disconnect", { as: A });
    expect(await getAccount(env, A)).toBeNull();
    expect(await reel("reel-a")).toBeNull();
    expect(await commentRow("c-a")).toBeNull();
    for (const t of ["ctas", "audit_log"]) expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first("n"), t).toBe(0);
    expect(await reel("reel-b")).not.toBeNull();
    expect(await commentRow("c-b")).not.toBeNull();
    expect(await reel("own-reel")).not.toBeNull();
  });

  it("the server's own Reels survive a disconnect, and a pause does too", async () => {
    stubFetch(() => Response.json({ success: true }));
    await ok("POST", "/api/pause", { as: OWN });
    const res = await call("POST", "/account/disconnect", { as: OWN });
    expect(await (await call("GET", res.headers.get("location")!, {}, env)).text()).toContain("keeps its Reels and comments");
    const status = async (query: string) => (await call("GET", `/connect/deletion?id=x${query}`)).text();
    expect(await status("&own=1")).toContain("keeps its Reels and comments");
    expect(await status("&own=1")).not.toContain("Reels, comments and settings are deleted");
    expect(await status("")).toContain("Reels, comments and settings are deleted");
    expect(await getAccount(env, OWN)).toBeNull();
    expect(await reel("own-reel")).not.toBeNull();
    expect(await loadAccount(env, null)).toMatchObject({ storedToken: null, paused: true });
  });
});

describe("a disconnect, when something else happens at the same time", () => {
  beforeEach(() => void stubFetch(() => Response.json({ success: true })));

  /** `meanwhile` runs between what a request reads and the batch it then writes. */
  const racing = (meanwhile: () => Promise<unknown>): Env => {
    const race = (db: D1Database) =>
      ({ prepare: db.prepare.bind(db), batch: (statements: D1PreparedStatement[]) => meanwhile().then(() => db.batch(statements)) }) as unknown as D1Database;
    const e: Env = env;
    return { ...e, DB: race(e.DB), tenantDb: e.tenantDb && ((id) => race(e.tenantDb!(id))) };
  };
  const disconnectOwn = (e: Env) => call("POST", "/account/disconnect", { as: OWN }, e);
  const pausedBy = (by: unknown) => () => env.DB.prepare("UPDATE accounts SET paused_at = 5, paused_by = ? WHERE ig_user_id = ?").bind(by, OWN).run();

  it.each(["creator", "operator"])("keeps a pause by the %s on the server's own account until the operator resumes", async (by) => {
    await env.DB.prepare("UPDATE reels SET dm_template = 'Here: https://x.example' WHERE media_id = 'own-reel'").run();
    await disconnectOwn(racing(pausedBy(by)));
    expect(await getAccount(env, OWN)).toBeNull();
    await env.DB.prepare("UPDATE audit_log SET at = at - 864000000").run(); // however long ago
    await consume(comment());
    expect(await commentRow("c1")).toMatchObject({ dm_status: "pending", last_error: "paused_by_creator" });
    expect((await buildSummary(env, Date.now())).paused).toBe("disconnected_while_paused");

    await resume(env);
    expect((await buildSummary(env, Date.now())).paused).toBeNull();
    await consume(comment());
    expect((await commentRow("c1"))!.dm_status).toBe("dry_run");
  });

  it("keeps a pause that followed a resume while the disconnect waited", async () => {
    await disconnectOwn(
      racing(async () => {
        for (const path of ["/api/pause", "/api/resume", "/api/pause"]) await ok("POST", path, { as: OWN });
        await env.DB.prepare("UPDATE audit_log SET at = at + 1000").run(); // later than the disconnect began
      }),
    );
    expect(await loadAccount(env, null)).toMatchObject({ storedToken: null, paused: true });
  });

  it("the operator's resume ends only the pause it was for, however late it is stored", async () => {
    await disconnectOwn(racing(pausedBy("creator")));
    await resume(env);
    const late = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'resume'").first("detail");
    await env.DB.prepare("DELETE FROM audit_log WHERE action = 'resume'").run();

    await addAccount(OWN);
    await disconnectOwn(racing(pausedBy("creator")));
    await env.DB.prepare("INSERT INTO audit_log (ig_user_id, actor, action, detail, at) VALUES (?, 'operator', 'resume', ?, ?)").bind(OWN, late, Date.now()).run();
    await env.DB.prepare("UPDATE audit_log SET at = 1000").run(); // both disconnects in the same millisecond
    expect((await loadAccount(env, null))!.paused).toBe(true);
    await resume(env);
    expect((await loadAccount(env, null))!.paused).toBe(false);
  });

  it("the operator's resume of the server leaves a connected account's pause alone", async () => {
    await disconnectOwn(racing(pausedBy("creator")));
    await addAccount(OWN);
    await resume(env);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'resume'").first("n")).toBe(0);
  });

  it("a resume that comes too late fails and doesn't end the pause", async () => {
    await pausedBy("creator")();
    const res = await call("POST", "/api/resume", { as: OWN }, racing(() => disconnectOwn(env)));
    expect(res.status).toBe(409);
    expect(await loadAccount(env, null)).toMatchObject({ storedToken: null, paused: true });
  });

  it("a creator's resume just after the operator paused fails and isn't recorded", async () => {
    await pausedBy("creator")();
    expect((await call("POST", "/api/resume", { as: OWN }, racing(pausedBy("operator")))).status).toBe(409);
    expect(await getAccount(env, OWN)).toMatchObject({ paused_by: "operator" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first("n")).toBe(0);
  });

  it("goes on answering when it wasn't paused, also after an earlier pause", async () => {
    await disconnectOwn(racing(pausedBy("creator")));
    await addAccount(OWN);
    await disconnectOwn(env);
    expect((await loadAccount(env, null))!.paused).toBe(false);
  });

  it.each([A, OWN])("leaves a new connection of the account and its data alone (%s)", async (as) => {
    await addComment("c-a", "reel-a");
    const reconnect = () => env.DB.prepare("UPDATE accounts SET connected_at = 2000 WHERE ig_user_id = ?").bind(as).run();
    await call("POST", "/account/disconnect", { as }, racing(reconnect));
    expect(await getAccount(env, as)).toMatchObject({ connected_at: 2000 });
    expect(await reel("reel-a")).not.toBeNull();
    expect(await commentRow("c-a")).not.toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first("n")).toBe(0);
  });
});

describe("what the creator set, in the pipeline", () => {
  beforeEach(() => env.DB.prepare("UPDATE reels SET dm_template = 'Here: https://x.example' WHERE media_id = 'own-reel'").run());

  it("holds DMs while paused, without filling the dead-letter queue, and sends them after", async () => {
    stubFetch();
    await ok("POST", "/api/pause", { as: OWN });
    const res = await consume(comment());
    expect(res.retryMessages).toHaveLength(0);
    expect(await commentRow("c1")).toMatchObject({ dm_status: "pending", last_error: "paused_by_creator" });

    await env.DB.prepare("UPDATE comments SET updated_at = 0").run();
    const send = vi.spyOn(env.COMMENTS_Q, "sendBatch");
    await reconcile(env, Date.now());
    expect(send).not.toHaveBeenCalled();
    await ok("POST", "/api/resume", { as: OWN });
    await reconcile(env, Date.now());
    expect(send).toHaveBeenCalledTimes(1);
    await consume(comment());
    expect((await commentRow("c1"))!.dm_status).toBe("dry_run");
  });

  it("holds DMs without retries also when the kill switch is on", async () => {
    stubFetch();
    await ok("POST", "/api/pause", { as: OWN });
    await env.TOKENS.put(PAUSED_KEY, "auth:190");
    expect((await consume(comment())).retryMessages).toHaveLength(0);
    expect((await commentRow("c1"))!.last_error).toBe("paused_by_creator");
  });

  it.each([null, "auth:190"])("skips public replies while paused (kill switch: %s)", async (killSwitch) => {
    await addComment("c1", "own-reel", { dm_status: "skipped", label: "other", reply_status: "queued" });
    await ok("POST", "/api/pause", { as: OWN });
    if (killSwitch) await env.TOKENS.put(PAUSED_KEY, killSwitch);
    const batch = createMessageBatch("public-replies", [{ id: "m", timestamp: new Date(), attempts: 1, body: { comment_id: "c1" } }]);
    await handleReplies(batch as Parameters<typeof handleReplies>[0], gemEnv());
    expect((await commentRow("c1"))!.reply_status).toBe("skipped");
  });

  it("lowers the DM budget, never raises it", async () => {
    await ok("PUT", "/api/settings", { as: OWN, body: { dm_per_hour: 3 } });
    expect(await dmBudgetLeft(env, Date.now())).toBe(3);
    expect(await dmBudgetLeft({ ...env, DM_PER_HOUR: "2" }, Date.now())).toBe(2);
  });

  it("writes replies in the saved voice", () => {
    const voice = { language: "english" as const, forms: "feminine" as const, tone: "Dry humour", examples: [{ comment: "wow", reply: "I know" }] };
    const ctx = { kind: "other" as const, comment: "nice", reelTitle: "t", faq: null };
    const prompt = (v?: typeof voice) => buildGemmaRequest({ ...ctx, voice: v }).systemInstruction.parts[0].text;
    expect(prompt(voice)).toContain("Dry humour");
    expect(prompt(voice)).toContain("Reply: I know");
    expect(prompt(voice)).toContain("Always reply in English");
    expect(prompt(voice)).not.toContain("You are a man");
    expect(prompt({ ...voice, examples: [] })).not.toContain("Reply: ");
    expect(prompt()).toContain("You are a man");
    expect(validateReply("Main bataunga yaar", [], "other", voice)).toEqual({ ok: false, reason: "off_voice" });
    expect(validateReply("Main bataungi yaar", [], "other", voice)).toEqual({ ok: true });
    expect(validateReply("Main bataungi yaar", [], "other")).toEqual({ ok: false, reason: "off_voice" });
  });
});

describe("the app's files", () => {
  const ASSETS = {
    async fetch(r: Request) {
      const path = new URL(r.url).pathname;
      return path === "/app/" || path === "/app/assets/index-1.js" ? new Response(path) : new Response("no", { status: 404 });
    },
  };
  const get = (path: string, e: Partial<Env> = { ASSETS }) => handleApp(new Request(`${ORIGIN}${path}`), { ...env, ...e } as Env);

  it("serves index.html for every page, with a strict policy, and files as they are", async () => {
    for (const p of ["/app", "/app/reels/123"]) {
      const res = await get(p);
      expect(await res.text()).toBe("/app/");
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(res.headers.get("cache-control")).toBe("no-cache");
    }
    const file = await get("/app/assets/index-1.js");
    expect(file.headers.get("cache-control")).toContain("immutable");
    expect((await get("/app/assets/nope.js")).status).toBe(404);
  });

  it("says so when it isn't built", async () => {
    expect((await get("/app", { ASSETS: undefined })).status).toBe(503);
  });
});
