import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRequest, decide, LIKE_THRESHOLD } from "../src/decisions";
import worker from "../src/index";
import { likeDelaySeconds, renewFbTokenIfDue, requeueFailedLikes, shouldLike } from "../src/likes";
import type { CommentMessage, Env, ReplyMessage } from "../src/types";
import { addReel, commentRow, gemEnv, resetDb, stubFetch, type Verdict } from "./helpers";

const DAY = 24 * 60 * 60 * 1000;
const live = { ...env, DRY_RUN: "false" } as Env;
const fbToken = { access_token: "fb-tok", ig_user_id: "17841400000000001" };

function capturingReplies(over: Partial<Env> = {}) {
  const sent: Array<{ body: ReplyMessage; delaySeconds?: number }> = [];
  const q = { send: async (body: ReplyMessage, o?: { delaySeconds?: number }) => void sent.push({ body, delaySeconds: o?.delaySeconds }) };
  return { e: gemEnv({ REPLIES_Q: q, ...over }) as Env, sent };
}

async function runComments(messages: CommentMessage[], e: Env, verdict?: (t: string) => Verdict) {
  stubFetch(undefined, verdict);
  const batch = createMessageBatch<CommentMessage>(
    "comments-in",
    messages.map((body, i) => ({ id: `m${i}`, timestamp: Date.now(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, e, ctx);
  await getQueueResult(batch, ctx);
}

const comment = (id: string, text: string): CommentMessage => ({ comment_id: id, media_id: "reel-1", user_id: `u-${id}`, username: null, text, ts: Date.now() });

async function runLike(commentId: string, e: Env) {
  const batch = createMessageBatch<ReplyMessage>("public-replies", [
    { id: "l1", timestamp: Date.now(), attempts: 1, body: { comment_id: commentId, action: "like" } },
  ]);
  let delay: number | undefined;
  const m = batch.messages[0];
  const orig = m.retry.bind(m);
  m.retry = (opts?: QueueRetryOptions) => {
    delay = opts?.delaySeconds;
    orig(opts);
  };
  const ctx = createExecutionContext();
  await worker.queue(batch, e, ctx);
  const r = await getQueueResult(batch, ctx);
  return { acked: r.explicitAcks.includes("l1"), retried: r.retryMessages.length > 0, delay };
}

async function queuedLikeRow(id = "c-1") {
  await env.DB.prepare(
    `INSERT INTO comments (comment_id, media_id, user_id, text, commented_at, dm_status, like_status, updated_at)
     VALUES (?, 'reel-1', 'u1', 'Sahi baat he', ?, 'skipped', 'queued', ?)`,
  )
    .bind(id, Date.now(), Date.now())
    .run();
}

beforeEach(async () => {
  await resetDb();
  await env.TOKENS.delete("fb_token");
  await env.TOKENS.delete("likes_paused");
  await addReel("reel-1");
});
afterEach(() => vi.restoreAllMocks());

describe("like decision", () => {
  it("asks a like question per comment in the same Decisions call", () => {
    const req = buildRequest({ title: "Baagh", askLike: true }, [{ id: "a", text: "❤️" }, { id: "b", text: "fake" }]);
    expect(Object.keys(req.questions).sort()).toEqual(["l0", "l1", "q0", "q1"]);
    expect(req.questions.l1.instructions).toContain("comments.q1");
    expect(Object.keys(req.questions.l0.criteria)).toEqual(["like", "skip"]);
  });

  it("asks no like question when likes are off (the default)", async () => {
    const spy = stubFetch();
    const { e } = capturingReplies({ LIKES_ENABLED: undefined });
    const batch = createMessageBatch<CommentMessage>("comments-in", [{ id: "m0", timestamp: Date.now(), attempts: 1, body: comment("c", "Sahi baat he") }]);
    const ctx = createExecutionContext();
    await worker.queue(batch, e, ctx);
    const result = await getQueueResult(batch, ctx);
    const calls = spy.mock.calls.filter(([u]) => String(u instanceof Request ? u.url : u).includes("/decisions"));
    expect(calls).toHaveLength(1);
    expect(Object.keys(JSON.parse(String(calls[0][1]!.body)).questions)).toEqual(["q0"]);
    // Classified on the normal path, not a Decisions failure + retry.
    expect(result.retryMessages).toEqual([]);
    expect(await commentRow("c")).toMatchObject({ label: "other", label_source: "decisions", like_status: null, like_score: null });
  });

  it("reads the like probability back per comment", async () => {
    const f = vi.fn(async () =>
      Response.json({
        answers: {
          q0: { choice: "other", probabilities: { other: 0.9, wants_link: 0.02 } },
          l0: { choice: "like", probabilities: { like: 0.93, skip: 0.07 } },
          q1: { choice: "other", probabilities: { other: 0.9, wants_link: 0.01 } },
        },
      }),
    ) as unknown as typeof fetch;
    const out = await decide("k", { title: null, askLike: true }, [{ id: "a", text: "❤️" }, { id: "b", text: "x" }], f);
    if (!out.ok) throw new Error("expected ok");
    expect(out.results.get("a")!.like).toBe(0.93);
    expect(out.results.get("b")!.like).toBeNull(); // no l1 answer: no like
  });

  it.each([
    [0.95, "Sahi baat he", true],
    [LIKE_THRESHOLD, "❤️", true],
    [0.69, "Yes", false],
    [null, "nice", false],
    [0.99, "@friend 😂", false],
  ] as const)("score %s on %j → like %s", (score, text, like) => expect(shouldLike(score, text)).toBe(like));

  it("waits 5–60 s before liking", () => {
    expect(likeDelaySeconds(() => 0)).toBe(5);
    expect(likeDelaySeconds(() => 0.9999)).toBe(60);
  });
});

describe("queueing likes from the comments consumer", () => {
  const verdict = (t: string): Verdict =>
    t.includes("profile") ? { choice: "spam", wants_link: 0.01 } : t.includes("fake") ? { choice: "other", wants_link: 0.01, like: 0.01 } : { choice: "other", wants_link: 0.02, like: 0.95 };

  it("queues a like for a good comment and records the score; skips spam and 'fake story'", async () => {
    const { e, sent } = capturingReplies();
    await runComments([comment("good", "Sahi baat he"), comment("spam", "check my profile"), comment("fake", "this is fake")], e, verdict);
    expect(await commentRow("good")).toMatchObject({ like_status: "queued", like_score: 0.95 });
    expect(await commentRow("spam")).toMatchObject({ like_status: "skipped" });
    expect(await commentRow("fake")).toMatchObject({ like_status: "skipped", like_score: 0.01 });
    const likes = sent.filter((s) => s.body.action === "like");
    expect(likes).toHaveLength(1);
    expect(likes[0].body).toEqual({ comment_id: "good", action: "like" });
    expect(likes[0].delaySeconds).toBeGreaterThanOrEqual(5);
  });

  it("never likes a comment labelled spam, whatever its like score", async () => {
    const { e, sent } = capturingReplies();
    await runComments([comment("s", "nice video, check my page")], e, () => ({ choice: "spam", wants_link: 0.01, like: 0.9 }));
    expect((await commentRow("s"))!.like_status).toBe("skipped");
    expect(sent.filter((x) => x.body.action === "like")).toEqual([]);
  });

  it("a like the queue refused is marked queue_failed and the reconciler sends it again", async () => {
    let fail = true;
    const sent: ReplyMessage[] = [];
    const q = { send: async (body: ReplyMessage) => { if (fail && body.action === "like") throw new Error("queue down"); sent.push(body); } };
    const e = gemEnv({ REPLIES_Q: q }) as Env;
    await runComments([comment("good", "Sahi baat he")], e, verdict);
    expect((await commentRow("good"))!.like_status).toBe("queue_failed");
    fail = false;
    expect(await requeueFailedLikes(e, Date.now())).toBe(1);
    expect((await commentRow("good"))!.like_status).toBe("queued");
    expect(sent.filter((m) => m.action === "like")).toEqual([{ comment_id: "good", action: "like" }]);
  });

  it("never likes a tag-only comment", async () => {
    const { e, sent } = capturingReplies();
    await runComments([comment("tag", "@rafsan_islam07")], e, () => ({ choice: "other", wants_link: 0.01, like: 0.99 }));
    expect((await commentRow("tag"))!.like_status).toBe("skipped");
    expect(sent.filter((s) => s.body.action === "like")).toEqual([]);
  });

  it("queues nothing with LIKES_ENABLED=false", async () => {
    const { e, sent } = capturingReplies({ LIKES_ENABLED: "false" });
    await runComments([comment("good", "Sahi baat he")], e, verdict);
    expect((await commentRow("good"))!.like_status).toBeNull(); // not even judged
    expect(sent.filter((s) => s.body.action === "like")).toEqual([]);
  });
});

describe("liking (public-replies consumer, action like)", () => {
  it("in DRY_RUN records the like without calling Meta", async () => {
    await queuedLikeRow();
    const spy = vi.spyOn(globalThis, "fetch");
    expect((await runLike("c-1", env)).acked).toBe(true);
    expect((await commentRow("c-1"))!.like_status).toBe("dry_run");
    expect(spy).not.toHaveBeenCalled();
  });

  it("likes through Facebook Login with the fb_token", async () => {
    await queuedLikeRow();
    await env.TOKENS.put("fb_token", JSON.stringify(fbToken));
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ success: true }));
    expect((await runLike("c-1", live)).acked).toBe(true);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://graph.facebook.com/v27.0/17841400000000001/likes");
    expect(JSON.parse(init.body as string)).toEqual({ comment_id: "c-1" });
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer fb-tok");
    expect((await commentRow("c-1"))!.like_status).toBe("liked");
  });

  it("skips when no Facebook token is stored", async () => {
    await queuedLikeRow();
    const spy = vi.spyOn(globalThis, "fetch");
    await runLike("c-1", live);
    expect((await commentRow("c-1"))!.like_status).toBe("skipped");
    expect(spy).not.toHaveBeenCalled();
  });

  it("a rejected Facebook token stops likes only, not replies or DMs", async () => {
    await queuedLikeRow();
    await env.TOKENS.put("fb_token", JSON.stringify(fbToken));
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ error: { code: 190, message: "expired" } }, { status: 401 }));
    const r = await runLike("c-1", live);
    expect(r).toMatchObject({ retried: true, delay: 900 });
    expect(await env.TOKENS.get("likes_paused")).toContain("auth:190");
    expect(await env.TOKENS.get("paused")).toBeNull();
  });

  it("waits 10 min on a rate limit and marks a deleted comment failed", async () => {
    await queuedLikeRow("c-1");
    await queuedLikeRow("c-2");
    await env.TOKENS.put("fb_token", JSON.stringify(fbToken));
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => Response.json({ error: { code: 4, message: "rate" } }, { status: 400 }));
    expect(await runLike("c-1", live)).toMatchObject({ retried: true, delay: 600 });
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => Response.json({ error: { code: 100, message: "does not exist" } }, { status: 400 }));
    await runLike("c-2", live);
    expect((await commentRow("c-2"))!.like_status).toBe("failed");
  });

  it("does nothing for a comment that isn't queued (already liked)", async () => {
    await queuedLikeRow();
    await env.DB.prepare("UPDATE comments SET like_status = 'liked'").run();
    const spy = vi.spyOn(globalThis, "fetch");
    expect((await runLike("c-1", live)).acked).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("Facebook token renewal", () => {
  it("renews a token with under 15 days left when the app id and secret are set", async () => {
    const now = Date.now();
    await env.TOKENS.put("fb_token", JSON.stringify({ ...fbToken, expires_at: now + 10 * DAY }));
    const f = vi.fn(async () => Response.json({ access_token: "fb-new", expires_in: 60 * 24 * 3600 })) as unknown as typeof fetch;
    expect(await renewFbTokenIfDue({ ...env, FB_APP_ID: "app", FB_APP_SECRET: "sec" } as Env, now, f)).toEqual({ renewed: true });
    expect(JSON.parse((await env.TOKENS.get("fb_token"))!)).toMatchObject({ access_token: "fb-new", ig_user_id: fbToken.ig_user_id });
  });

  it("leaves a fresh token alone and alerts when it can't renew", async () => {
    const now = Date.now();
    const f = vi.fn() as unknown as typeof fetch;
    await env.TOKENS.put("fb_token", JSON.stringify({ ...fbToken, expires_at: now + 40 * DAY }));
    expect(await renewFbTokenIfDue(env, now, f)).toEqual({ renewed: false });
    await env.TOKENS.put("fb_token", JSON.stringify({ ...fbToken, expires_at: now + 5 * DAY }));
    expect(await renewFbTokenIfDue(env, now, f)).toEqual({ renewed: false });
    expect(f).not.toHaveBeenCalled();
  });
});
