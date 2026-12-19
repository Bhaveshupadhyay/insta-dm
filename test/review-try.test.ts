/** Phase 5 (docs/PRODUCT_PLAN.md): the creator's offer in the DM decision, exact keywords, Review and "Try it". */
import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decideReview } from "../src/admin";
import type { ApiMe, ApiReelDetail, ApiReview, ApiTry } from "../src/api-types";
import { initialClassification, isStrictKeyword } from "../src/classify";
import { handleComments } from "../src/consumer";
import { CRON_DAILY, reconcile, runCron } from "../src/cron";
import { TRIES_PER_DAY } from "../src/dashboard";
import { buildRequest, CRITERIA, OFFER_CRITERIA } from "../src/decisions";
import worker from "../src/index";
import { PAUSED_KEY } from "../src/instagram";
import { sessionValue } from "../src/onboarding";
import type { CommentMessage, Env } from "../src/types";
import { resetReelCache } from "../src/webhook";
import { addReel, callsTo, commentRow, gemEnv, stubFetch } from "./helpers";

const ORIGIN = "https://worker.test";
const A = "17841400000000001";
const B = "17841400000000002";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** `route`: "POST /review/c1". */
async function call(route: string, as: string, body?: unknown, e: Env = gemEnv()) {
  const [method, path] = route.split(" ");
  const headers = { origin: ORIGIN, cookie: `mdm_session=${await sessionValue(env, { ig_user_id: as, connected_at: 1000 })}` };
  const req = new Request(`${ORIGIN}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, e, createExecutionContext());
}
async function ok<T>(...args: Parameters<typeof call>): Promise<T> {
  const res = await call(...args);
  const data = await res.json();
  expect(res.ok, JSON.stringify(data)).toBe(true);
  return data as T;
}

const usedSoFar = (used: number) =>
  env.DB.prepare("INSERT INTO daily_usage (ig_user_id, what, day, used) VALUES (?, 'tries', ?, ?)").bind(A, new Date().toISOString().slice(0, 10), used).run();

async function addComment(id: string, mediaId: string, over: Record<string, unknown> = {}) {
  const row = { user_id: `u-${id}`, username: "fan", text: "can I have it?", commented_at: Date.now() - HOUR, label: "review", label_source: "decisions", confidence: 0.6, dm_status: "review", reply_status: "pending", updated_at: Date.now(), ...over };
  await env.DB.prepare(`INSERT INTO comments (comment_id, media_id, ${Object.keys(row).join(", ")}) VALUES (?, ?, ${Object.keys(row).map(() => "?").join(", ")})`)
    .bind(id, mediaId, ...Object.values(row))
    .run();
}

async function consume(body: CommentMessage, e: Env = gemEnv()) {
  const batch = createMessageBatch<CommentMessage>("comments-in", [{ id: "m", timestamp: new Date(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await handleComments(batch, e);
  return getQueueResult(batch, ctx);
}
const comment = (text: string, over: Partial<CommentMessage> = {}): CommentMessage => ({
  comment_id: "c1", media_id: "reel-a", user_id: "u1", username: "fan", text, ts: Date.now(), account_id: A, ...over,
});

const cta = { offer: "Notion course", intent: "People who want the course", example_phrases: ["COURSE"], strict_keywords: [] as string[], dm_message: "Here you go!", dm_link: "https://example.com/c", enabled: true };
const saveCta = (over: Partial<typeof cta> = {}) => ok<ApiReelDetail>("PUT /reels/reel-a/cta", A, { ...cta, ...over });

const gemmaSays = (text: string) => (url: string) => {
  if (!url.includes(":generateContent")) throw new Error(`unexpected fetch ${url}`);
  return Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
};
const inputOf = (c: unknown[]) => JSON.parse(JSON.parse((c[1] as RequestInit).body as string).input);

beforeEach(async () => {
  for (const t of ["comments", "reels", "ctas", "accounts", "audit_log", "dm_recipients", "daily_usage"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.TOKENS.delete(PAUSED_KEY);
  await env.TOKENS.delete(`tries:${A}:${new Date().toISOString().slice(0, 10)}`);
  resetReelCache();
  for (const [id, media] of [[A, "reel-a"], [B, "reel-b"]]) {
    await env.DB.prepare("INSERT INTO accounts (ig_user_id, username, access_token, webhooks_subscribed, connected_at, updated_at) VALUES (?, ?, 'token', 1, 1000, 1000)").bind(id, `user.${id.slice(-1)}`).run();
    await addReel(media);
    await env.DB.prepare("UPDATE reels SET ig_user_id = ? WHERE media_id = ?").bind(id, media).run();
  }
});
afterEach(() => void vi.restoreAllMocks());

describe("the question about the offer", () => {
  it("asks about what the creator offers, and only then", () => {
    const asked = buildRequest({ title: "t", offer: " Notion course ", intent: "People who want it" }, [{ id: "a", text: "x" }]);
    expect(JSON.parse(asked.input)).toMatchObject({ offer: "Notion course", who_should_get_it: "People who want it" });
    expect(asked.questions.q0.criteria).toBe(OFFER_CRITERIA);
    const general = buildRequest({ title: "t", offer: "", intent: null }, [{ id: "a", text: "x" }]);
    expect(JSON.parse(general.input)).not.toHaveProperty("offer");
    expect(general.questions.q0.criteria).toBe(CRITERIA);
  });

  it("is what the consumer asks for a saved call to action", async () => {
    await saveCta();
    const spy = stubFetch();
    await consume(comment("link plz"));
    expect(inputOf(callsTo(spy, "/decisions")[0])).toMatchObject({ offer: cta.offer, who_should_get_it: cta.intent, request_phrases: ["COURSE"] });
    expect(await commentRow("c1")).toMatchObject({ dm_status: "dry_run", label_source: "decisions" });
  });

  it("isn't asked from the AI's own draft", async () => {
    await env.DB.prepare("INSERT INTO ctas (media_id, source, offer, strict_keywords, updated_at) VALUES ('reel-a', 'detected', 'a guess', '[\"hello\"]', 1)").run();
    const spy = stubFetch();
    await consume(comment("hello"));
    expect(inputOf(callsTo(spy, "/decisions")[0])).not.toHaveProperty("offer");
    expect((await commentRow("c1"))!.dm_status).toBe("skipped");
  });
});

describe("exact keywords", () => {
  it.each(["COURSE", "course", " Course!! 🙏", "#course", "ＣＯＵＲＳＥ", "course ❤️"])("%j is the keyword", (t) => expect(isStrictKeyword(t, ["Course"])).toBe(true));
  it.each(["I don't need the course", "course kab aayega", "courses", "@course", "@friend course", "🙏", ""])("%j is not", (t) => expect(isStrictKeyword(t, ["Course"])).toBe(false));
  it("reads Hindi, with its vowel signs", () => {
    expect(isStrictKeyword("लिंक 🙏", ["लिंक"])).toBe(true);
    expect(isStrictKeyword("लाक", ["लिंक"])).toBe(false);
  });
  it("is off unless the creator set one", () => expect(initialClassification("course").unclear).toBe(true));

  it("sends the DM without asking the AI, and asks it about everything else", async () => {
    await saveCta({ strict_keywords: ["COURSE"] });
    const spy = stubFetch();
    await consume(comment("course 🙏"));
    expect(callsTo(spy, "/decisions")).toHaveLength(0);
    expect(await commentRow("c1")).toMatchObject({ dm_status: "dry_run", label: "wants_link", label_source: "keyword", confidence: 1 });
    await consume(comment("I don't need the course", { comment_id: "c2", user_id: "u2" }));
    expect(callsTo(spy, "/decisions")).toHaveLength(1);
    expect((await commentRow("c2"))!.dm_status).toBe("skipped");
  });

  it("keeps the decision for a retry, also when the keyword is gone by then", async () => {
    await saveCta();
    await addComment("c1", "reel-a", { dm_status: "pending", label: "wants_link", label_source: "keyword", confidence: 1, user_id: "u1" });
    const spy = stubFetch();
    await consume(comment("course"));
    expect(callsTo(spy, "/decisions")).toHaveLength(0);
    expect(await commentRow("c1")).toMatchObject({ dm_status: "dry_run", label_source: "keyword" });
  });

  it("are saved once each, and checked", async () => {
    expect((await saveCta({ strict_keywords: ["COURSE", "course!", "link"] })).cta!.strict_keywords).toEqual(["course!", "link"]);
    for (const strict_keywords of [["🔥"], [""], "COURSE", Array(11).fill("x")]) expect((await call("PUT /reels/reel-a/cta", A, { ...cta, strict_keywords })).status).toBe(400);
  });
});

describe("review", () => {
  const list = (as = A, e?: Env) => ok<ApiReview>("GET /review", as, undefined, e);
  const ids = (r: ApiReview) => r.comments.map((c) => c.id);

  it("lists this account's unsure comments, oldest first, while a DM is possible", async () => {
    await addComment("new", "reel-a");
    await addComment("old", "reel-a", { commented_at: Date.now() - 2 * DAY });
    await addComment("expired", "reel-a", { commented_at: Date.now() - 6.6 * DAY });
    await addComment("sent", "reel-a", { dm_status: "sent" });
    await addComment("theirs", "reel-b");
    await addComment("served", "reel-a", { user_id: "u-served" });
    await env.DB.prepare("INSERT INTO dm_recipients (media_id, user_id, comment_id, sent_at) VALUES ('reel-a', 'u-served', 'other', 1)").run();
    const r = await list();
    expect(ids(r)).toEqual(["old", "new"]);
    expect(r).toMatchObject({ total: 2, comments: [{ hours_left: 107, can_send: true, confidence: 0.6, reel: { id: "reel-a" } }, {}] });
    expect((await ok<ApiMe>("GET /me", A)).review).toBe(2);
  });

  it("sends an approved comment through the normal DM path, without asking again", async () => {
    await addComment("c1", "reel-a", { user_id: "u1" });
    const send = vi.fn(async () => undefined);
    const left = await ok<ApiReview>("POST /review/c1", A, { action: "dm" }, gemEnv({ COMMENTS_Q: { send } }));
    expect(left).toEqual({ comments: [], total: 0 });
    const [queued] = send.mock.calls[0] as unknown as [CommentMessage];
    expect(queued).toMatchObject({ comment_id: "c1", account_id: A });
    const spy = stubFetch();
    await consume(queued);
    expect(spy).not.toHaveBeenCalled();
    expect(await commentRow("c1")).toMatchObject({ dm_status: "dry_run", label_source: "manual" });
    expect(await env.DB.prepare("SELECT action, detail FROM audit_log").first()).toEqual({ action: "review", detail: '{"comment_id":"c1","action":"dm"}' });
  });

  it("keeps an approval when the queue is down, for the reconciler, and says the DM will be late", async () => {
    await addComment("c1", "reel-a");
    await addComment("c2", "reel-a");
    const late = await ok<ApiReview>("POST /review/c1", A, { action: "dm" }, gemEnv({ COMMENTS_Q: { send: async () => { throw new Error("down"); } } }));
    expect(late).toMatchObject({ delayed: true, total: 1 });
    expect(await commentRow("c1")).toMatchObject({ dm_status: "pending", label_source: "manual" });
    expect(await ok<ApiReview>("POST /review/c2", A, { action: "dm" }, gemEnv({ COMMENTS_Q: { send: async () => {} } }))).not.toHaveProperty("delayed");
  });

  it("skips a comment for good", async () => {
    await addComment("c1", "reel-a");
    await ok("POST /review/c1", A, { action: "skip" });
    expect(await commentRow("c1")).toMatchObject({ dm_status: "skipped", reply_status: "skipped" });
    expect((await call("POST /review/c1", A, { action: "dm" })).status).toBe(409);
  });

  it("refuses another account's comment, and a wrong action", async () => {
    await addComment("theirs", "reel-b");
    for (const action of ["dm", "skip"]) expect((await call("POST /review/theirs", A, { action })).status).toBe(404);
    expect((await commentRow("theirs"))!.dm_status).toBe("review");
    await addComment("c1", "reel-a");
    expect((await call("POST /review/c1", A, { action: "maybe" })).status).toBe(400);
  });

  it("doesn't lose a comment by approving it while the DM is off", async () => {
    await addComment("c1", "reel-a");
    const refused = async (e?: Env) => {
      expect((await list(A, e)).comments[0].can_send).toBe(false);
      expect((await call("POST /review/c1", A, { action: "dm" }, e)).status).toBe(409);
      expect((await commentRow("c1"))!.dm_status).toBe("review");
    };
    await refused(gemEnv({ DMS_ENABLED: "false" }));
    await env.DB.prepare("UPDATE reels SET enabled = 0 WHERE media_id = 'reel-a'").run();
    await refused();
    await env.DB.prepare("UPDATE reels SET enabled = 1, dm_template = '' WHERE media_id = 'reel-a'").run();
    await refused();
  });

  it("checks the Reel again as it saves an approval, so one switched off just then keeps its comment", async () => {
    await addComment("c1", "reel-a");
    for (const off of ["enabled = 0", "enabled = 1, dm_template = ' '"]) {
      await env.DB.prepare(`UPDATE reels SET ${off} WHERE media_id = 'reel-a'`).run();
      await expect(decideReview(gemEnv(), "c1", { action: "dm" })).rejects.toMatchObject({ status: 409 });
      expect(await commentRow("c1")).toMatchObject({ dm_status: "review", label_source: "decisions" });
    }
  });

  it("expires with the DM window", async () => {
    await addComment("expired", "reel-a", { commented_at: Date.now() - 6.6 * DAY });
    await addComment("open", "reel-a");
    await reconcile(env, Date.now());
    expect((await commentRow("expired"))!.dm_status).toBe("expired");
    expect((await commentRow("open"))!.dm_status).toBe("review");
  });
});

describe("try it", () => {
  const attempt = (text: string, e?: Env) => ok<ApiTry>("POST /reels/reel-a/try", A, { comment: text }, e);
  const DM = "Here you go!\nhttps://example.com/c\n\nSent automatically";

  it("shows the DM and the public reply, and sends and stores nothing", async () => {
    await saveCta();
    const spy = stubFetch(gemmaSays("Sent it, check your DMs 🙌"));
    const send = vi.fn();
    const r = await attempt("link plz", gemEnv({ DRY_RUN: "false", COMMENTS_Q: { send }, REPLIES_Q: { send } }));
    expect(r).toEqual({ label: "wants_link", confidence: 0.95, exact: false, dm: { verdict: "send", text: DM }, dm_off: null, reply: { text: "Sent it, check your DMs 🙌", why: null } });
    expect(inputOf(callsTo(spy, "/decisions")[0]).offer).toBe(cta.offer);
    expect(callsTo(spy, "graph.")).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    for (const t of ["comments", "dm_recipients"]) expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first("n"), t).toBe(0);
  });

  it("says when it would wait for review, and when there is no answer", async () => {
    await saveCta();
    stubFetch(gemmaSays("Thank you!"));
    expect(await attempt("can you please share the link")).toMatchObject({ dm: { verdict: "review", text: DM }, reply: { text: null, why: "review" } });
    expect(await attempt("check my profile")).toMatchObject({ label: "spam", dm: { verdict: "no", text: null }, dm_off: null, reply: { why: "spam" } });
    expect(await attempt("@riya dekh")).toMatchObject({ dm: { verdict: "no" }, reply: { why: "tags" } });
    expect(await attempt("loved it")).toMatchObject({ label: "other", dm: { verdict: "no" }, reply: { text: "Thank you!" } });
  });

  it("works before the DM is switched on, and says what is off", async () => {
    await saveCta({ enabled: false, strict_keywords: ["COURSE"] });
    stubFetch(gemmaSays("Sent it, check your DMs 🙌"));
    expect(await attempt("course")).toMatchObject({ exact: true, dm: { verdict: "send", text: DM }, dm_off: "reel" });
    await saveCta();
    expect(await attempt("link", gemEnv({ DMS_ENABLED: "false" }))).toMatchObject({ dm: { verdict: "send" }, dm_off: "server" });
    await saveCta({ enabled: false, dm_message: "", dm_link: "" });
    expect(await attempt("link")).toMatchObject({ label: "wants_link", dm: { verdict: "no", text: null }, dm_off: "no_message" });
  });

  it("says when the AI can't be reached, instead of guessing", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 503 }));
    expect((await call("POST /reels/reel-a/try", A, { comment: "link" })).status).toBe(502);
    expect((await call("POST /reels/reel-a/try", A, { comment: "link" }, env)).status).toBe(503);
  });

  it("has a daily limit, and asks for a comment", async () => {
    const spy = stubFetch(gemmaSays("Thanks!"));
    expect((await call("POST /reels/reel-a/try", A, { comment: "  " })).status).toBe(400);
    await usedSoFar(TRIES_PER_DAY);
    expect((await call("POST /reels/reel-a/try", A, { comment: "link" })).status).toBe(429);
    expect(spy).not.toHaveBeenCalled();
  });

  it("doesn't let requests at the same time past the daily limit", async () => {
    stubFetch(gemmaSays("Thanks!"));
    await usedSoFar(TRIES_PER_DAY - 2);
    const all = await Promise.all(Array.from({ length: 6 }, () => call("POST /reels/reel-a/try", A, { comment: "check my profile" })));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 429, 429, 429, 429]);
    expect(await env.DB.prepare("SELECT used FROM daily_usage").first("used")).toBe(TRIES_PER_DAY);
  });

  it("forgets the counts of past days, not today's", async () => {
    await usedSoFar(3);
    await env.DB.prepare("INSERT INTO daily_usage (ig_user_id, what, day, used) VALUES (?, 'tries', '2020-01-01', 9)").bind(A).run();
    await runCron(CRON_DAILY, env).catch(() => undefined); // the rest of the daily job isn't set up here
    expect((await env.DB.prepare("SELECT used FROM daily_usage").all()).results).toEqual([{ used: 3 }]);
  });
});
