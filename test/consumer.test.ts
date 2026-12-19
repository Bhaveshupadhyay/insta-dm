import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DECISIONS_MAX_ATTEMPTS, decisionsRetryDelay, isTransientDecisionsError } from "../src/consumer";
import worker from "../src/index";
import type { CommentMessage, Env } from "../src/types";
import { addReel, commentRow, resetDb } from "./helpers";

let seq = 0;
function msg(body: Partial<CommentMessage> = {}, id = `m${++seq}`) {
  return {
    id,
    timestamp: Date.now(),
    attempts: 1,
    body: {
      comment_id: "c-1",
      media_id: "reel-1",
      user_id: "1111",
      username: "fan_one",
      text: "link plz",
      ts: Date.now(),
      ...body,
    } satisfies CommentMessage,
  };
}

// Every DM is decided by the Decisions API, so the tests run with a key and a
// fetch stub that answers Decisions calls with `verdict(text)` and Instagram
// calls with `ig(url, init)`.
const gem = { ...env, GEMINI_API_KEY: "gem-key" } as Env;
const ASKS = new Set(["link plz", "link?", "bhejo"]);
type Verdict = { choice: string; wants_link: number };
const defaultVerdict = (text: string): Verdict =>
  ASKS.has(text) ? { choice: "wants_link", wants_link: 0.95 } : { choice: "other", wants_link: 0.05 };
let verdict: (text: string) => Verdict;
let decisionsDown: Response | "network" | null;
let ig: (url: string, init?: RequestInit) => Promise<Response>;
let fetchSpy: ReturnType<typeof vi.spyOn>;

const urlOf = (input: unknown) => String(input instanceof Request ? input.url : input);
const callsTo = (part: string) => fetchSpy.mock.calls.filter((c: unknown[]) => urlOf(c[0]).includes(part));
const igCalls = () => callsTo("graph.instagram.com");
const decisionCalls = () => callsTo("/v1beta/decisions");
const sentComments = (call: unknown[]) => JSON.parse(JSON.parse((call[1] as RequestInit).body as string).input).comments;

async function run(messages: ReturnType<typeof msg>[], e: Env = gem) {
  const batch = createMessageBatch<CommentMessage>("comments-in", messages);
  // getQueueResult() doesn't record retry delays, so capture them here.
  const delays = new Map<string, number | undefined>();
  for (const m of batch.messages) {
    const orig = m.retry.bind(m);
    m.retry = (opts?: QueueRetryOptions) => {
      delays.set(m.id, opts?.delaySeconds);
      orig(opts);
    };
  }
  const ctx = createExecutionContext();
  await worker.queue(batch, e, ctx);
  const result = await getQueueResult(batch, ctx);
  return {
    ...result,
    retryMessages: result.retryMessages.map((r) => ({ msgId: r.msgId, delaySeconds: delays.get(r.msgId) })),
  };
}

const live = { ...gem, DRY_RUN: "false" } as Env;

async function recipients() {
  return (await env.DB.prepare("SELECT * FROM dm_recipients").all()).results;
}

async function fillBudget(n: number) {
  const now = Date.now();
  const stmts = Array.from({ length: n }, (_, i) =>
    env.DB.prepare(
      `INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, dm_sent_at, updated_at)
       VALUES (?, 'reel-1', ?, ?, 'sent', ?, ?)`,
    ).bind(`old-${i}`, `u-old-${i}`, now, now - 1000, now),
  );
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

function igResponse(status: number, body: unknown = { recipient_id: "1", message_id: "m" }, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

beforeEach(async () => {
  await resetDb();
  await addReel("reel-1");
  verdict = defaultVerdict;
  decisionsDown = null;
  ig = async () => igResponse(200);
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (!url.includes("/v1beta/decisions")) return ig(url, init);
    if (decisionsDown === "network") throw new TypeError("fetch failed");
    if (decisionsDown) return decisionsDown.clone();
    const comments: Record<string, string> = JSON.parse(JSON.parse(init!.body as string).input).comments;
    const answers = Object.fromEntries(
      Object.entries(comments).map(([k, text]) => {
        const v = verdict(text);
        const rest = (1 - v.wants_link) / 3;
        return [k, { type: "choice", choice: v.choice, probabilities: { wants_link: v.wants_link, other: rest, question: rest, spam: rest }, confidence: 0.9 }];
      }),
    );
    return Response.json({ answers });
  });
});
afterEach(() => vi.restoreAllMocks());

describe("claim and checks", () => {
  it("drops a duplicate delivered in the same batch", async () => {
    const result = await run([msg({}, "a"), msg({}, "b")]);
    expect(result.explicitAcks).toEqual(["a", "b"]);
    expect((await env.DB.prepare("SELECT * FROM comments").all()).results).toHaveLength(1);
  });

  it("drops a duplicate delivered in a later batch without touching the row", async () => {
    await run([msg()]);
    const result = await run([msg({ text: "changed" }, "late")]);
    expect(result.explicitAcks).toEqual(["late"]);
    expect(await commentRow("c-1")).toMatchObject({ text: "link plz", dm_status: "dry_run", attempts: 1 });
  });

  it("marks comments older than 6.5 days expired", async () => {
    await run([msg({ ts: Date.now() - 6.6 * 24 * 3600 * 1000 })]);
    expect((await commentRow("c-1"))!.dm_status).toBe("expired");
  });

  it("skips comments on a disabled Reel", async () => {
    await addReel("reel-1", 0);
    await run([msg()]);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "skipped", last_error: "reel_disabled" });
  });

  it("keeps processing the batch when one message fails", async () => {
    // A null user_id violates NOT NULL, so the claim throws for the first only.
    const result = await run([msg({ comment_id: "bad", user_id: null as unknown as string }, "x"), msg({ comment_id: "c-2" }, "y")]);
    expect(result.retryMessages.map((r) => r.msgId)).toEqual(["x"]);
    expect(result.explicitAcks).toEqual(["y"]);
    expect((await commentRow("c-2"))!.dm_status).toBe("dry_run");
  });
});

describe("classification", () => {
  it("records a dry-run DM for a link request the Decisions API approves", async () => {
    await run([msg()]);
    const row = await commentRow("c-1");
    expect(row).toMatchObject({ label: "wants_link", confidence: 0.95, label_source: "decisions", dm_status: "dry_run" });
    expect(row!.dm_sent_at).toBeTypeOf("number");
    expect(await recipients()).toHaveLength(1);
  });

  it("never DMs on a Reel with no link set (found by itself) and queues a public reply instead", async () => {
    await env.DB.prepare("UPDATE reels SET dm_template = '', keywords = '[]' WHERE media_id = 'reel-1'").run();
    await run([msg()], live);
    expect(await commentRow("c-1")).toMatchObject({ label: "wants_link", dm_status: "skipped", last_error: "no_dm_offer", reply_status: "queued", dm_sent_at: null });
    expect(await recipients()).toHaveLength(0);
    expect(igCalls()).toHaveLength(0);
  });

  it.each([
    ["link plz", "wants_link"],
    ["I watched this three times, can you please share the link with me", "review"],
  ])("with DMs off, %j (%s) gets a public reply and no DM", async (text, label) => {
    if (label === "review") verdict = () => ({ choice: "wants_link", wants_link: 0.65 });
    await run([msg({ text })], { ...live, DMS_ENABLED: "false" } as Env);
    expect(await commentRow("c-1")).toMatchObject({ label, dm_status: "skipped", last_error: "dms_off", reply_status: "queued", dm_sent_at: null });
    expect(await recipients()).toHaveLength(0);
    expect(igCalls()).toHaveLength(0);
  });

  it("with DMs off, a reply the queue refuses puts the comment back to pending and retries it", async () => {
    const down = { send: async () => { throw new Error("queue down"); } };
    const r = await run([msg({ text: "link plz" })], { ...live, DMS_ENABLED: "false", REPLIES_Q: down } as unknown as Env);
    expect(r.retryMessages).toHaveLength(1);
    expect(r.explicitAcks).toEqual([]);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "pending", last_error: "reply_queue_failed" });
  });

  it.each([
    ["I don't need the link", { choice: "other", wants_link: 0.04 }, "skipped", "other"],
    ["amazing video bhai", { choice: "other", wants_link: 0.02 }, "skipped", "other"],
    ["check my profile 🔥", { choice: "spam", wants_link: 0.01 }, "skipped", "spam"],
    ["which camera do you use?", { choice: "question", wants_link: 0.1 }, "skipped", "question"],
    ["I watched this three times, can you please share the link with me", { choice: "wants_link", wants_link: 0.65 }, "review", "review"],
  ])("%j → %s (%s), never decided by keywords", async (text, v, status, label) => {
    verdict = () => v;
    await run([msg({ text })]);
    expect(decisionCalls()).toHaveLength(1);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: status, label, label_source: "decisions", dm_sent_at: null });
    expect(await recipients()).toHaveLength(0);
  });

  it("gives a user one DM per Reel however many times they comment", async () => {
    await run([msg({ comment_id: "c-1" }), msg({ comment_id: "c-2", text: "link?" }), msg({ comment_id: "c-3", text: "bhejo" })]);
    const { results } = await env.DB.prepare("SELECT comment_id, dm_status FROM comments ORDER BY comment_id").all();
    expect(results).toEqual([
      { comment_id: "c-1", dm_status: "dry_run" },
      { comment_id: "c-2", dm_status: "duplicate_user" },
      { comment_id: "c-3", dm_status: "duplicate_user" },
    ]);
  });

  it("DMs the same user again on a different Reel", async () => {
    await addReel("reel-2");
    await run([msg({ comment_id: "c-1" }), msg({ comment_id: "c-2", media_id: "reel-2" })]);
    expect((await commentRow("c-2"))!.dm_status).toBe("dry_run");
  });
});

describe("hourly budget", () => {
  it("holds the DM, frees the reservation and retries in 5 min when the budget is used up", async () => {
    await fillBudget(600);
    const result = await run([msg({}, "over")]);
    expect(result.retryMessages).toEqual([{ msgId: "over", delaySeconds: 300 }]);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "pending", last_error: "budget_exhausted", dm_sent_at: null });
    expect(await recipients()).toHaveLength(0);
  });

  it("doubles the delay while Meta reports usage above 80%", async () => {
    await fillBudget(600);
    await env.TOKENS.put("ig_usage_high", "85");
    const result = await run([msg({}, "over")]);
    expect(result.retryMessages).toEqual([{ msgId: "over", delaySeconds: 600 }]);
  });

  it("lets the retried message take its pending row back once the budget frees up", async () => {
    await fillBudget(600);
    await run([msg()]);
    await env.DB.prepare("UPDATE comments SET dm_sent_at = dm_sent_at - 3600000 WHERE comment_id LIKE 'old-%'").run();
    const result = await run([msg({}, "retry")]);
    expect(result.explicitAcks).toEqual(["retry"]);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "dry_run", attempts: 2 });
  });

  it("caps a 1,000-comment dry run at 600 DMs in the hour", async () => {
    const all = Array.from({ length: 1000 }, (_, i) => msg({ comment_id: `load-${i}`, user_id: `u-${i}` }));
    let retried = 0;
    for (let i = 0; i < all.length; i += 10) {
      retried += (await run(all.slice(i, i + 10))).retryMessages.length;
    }
    const counts = (
      await env.DB.prepare("SELECT dm_status, COUNT(*) AS n FROM comments GROUP BY dm_status ORDER BY dm_status").all()
    ).results;
    expect(counts).toEqual([
      { dm_status: "dry_run", n: 600 },
      { dm_status: "pending", n: 400 },
    ]);
    expect(retried).toBe(400);
    expect(await recipients()).toHaveLength(600);
  }, 120_000);
});

describe("live sending (DRY_RUN=false, Instagram mocked)", () => {
  beforeEach(async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok-123" }));
  });

  it("sends the Reel's DM template as a private reply", async () => {
    const result = await run([msg({}, "m")], live);
    expect(result.explicitAcks).toEqual(["m"]);
    expect(igCalls()).toHaveLength(1);
    const [url, init] = igCalls()[0] as [string, RequestInit];
    expect(url).toBe(`https://graph.instagram.com/${env.IG_API_VERSION}/${env.IG_USER_ID}/messages`);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer tok-123");
    expect(JSON.parse(init.body as string)).toEqual({
      recipient: { comment_id: "c-1" },
      message: { text: "Here is the link: https://example.com\n\nSent automatically" },
    });
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "sent" });
  });

  it("treats 'already replied' as sent", async () => {
    ig = async () => igResponse(400, { error: { code: 10900, message: "Activity already replied to" } });
    await run([msg()], live);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "sent", last_error: "already_replied" });
  });

  it("retries in 5–15 min on a Meta rate limit and frees the reservation", async () => {
    ig = async () => igResponse(400, { error: { code: 613, message: "Calls within one hour exceeded" } });
    const result = await run([msg({}, "m")], live);
    const delay = result.retryMessages[0].delaySeconds!;
    expect(delay).toBeGreaterThanOrEqual(300);
    expect(delay).toBeLessThan(900);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "pending", last_error: "rate_limited:613" });
    expect(await recipients()).toHaveLength(0);
  });

  it("backs off on a 5xx or network error", async () => {
    ig = async () => {
      throw new Error("connection reset");
    };
    const result = await run([msg({}, "m")], live);
    expect(result.retryMessages[0].delaySeconds).toBeGreaterThanOrEqual(30);
    expect((await commentRow("c-1"))!.dm_status).toBe("pending");
  });

  it("pauses all sending on an expired token, then holds later DMs without calling Instagram", async () => {
    ig = async () => igResponse(401, { error: { code: 190, error_subcode: 463, message: "Session has expired" } });
    const first = await run([msg({}, "a")], live);
    expect(first.retryMessages).toEqual([{ msgId: "a", delaySeconds: 900 }]);
    expect(JSON.parse((await env.TOKENS.get("paused"))!)).toMatchObject({ reason: "auth:190" });

    const second = await run([msg({ comment_id: "c-2", user_id: "2222" }, "b")], live);
    expect(second.retryMessages).toEqual([{ msgId: "b", delaySeconds: 900 }]);
    expect(igCalls()).toHaveLength(1);
    expect(await commentRow("c-2")).toMatchObject({ dm_status: "pending", last_error: "paused" });
  });

  it("pauses when there is no access token in KV", async () => {
    await env.TOKENS.delete("ig_token");
    await run([msg()], live);
    expect(igCalls()).toHaveLength(0);
    expect(JSON.parse((await env.TOKENS.get("paused"))!)).toMatchObject({ reason: "no_access_token" });
  });

  it("marks a deleted comment failed and lets the user's next comment get the DM", async () => {
    const replies = [igResponse(400, { error: { code: 100, error_subcode: 33, message: "Object does not exist" } }), igResponse(200)];
    ig = async () => replies.shift()!;
    const result = await run([msg({}, "m"), msg({ comment_id: "c-2" }, "n")], live);
    expect(result.explicitAcks).toEqual(["m", "n"]);
    expect((await commentRow("c-1"))!.dm_status).toBe("failed");
    expect((await commentRow("c-2"))!.dm_status).toBe("sent");
  });

  it("records Meta's usage header so budget retries slow down", async () => {
    ig = async () => igResponse(200, {}, { "x-app-usage": JSON.stringify({ call_count: 91, total_time: 3, total_cputime: 2 }) });
    await run([msg()], live);
    expect(await env.TOKENS.get("ig_usage_high")).toBe("91");
  });
});

describe("Decisions API decides every DM (Gemini mocked)", () => {
  it("sends every comment with text, in one call per Reel, and applies the thresholds", async () => {
    const v: Record<string, Verdict> = {
      link: { choice: "wants_link", wants_link: 0.93 },
      "wow can you also share this with my sister she would love it": { choice: "wants_link", wants_link: 0.65 },
      "this is so beautiful": { choice: "other", wants_link: 0.02 },
    };
    verdict = (t) => v[t];
    await run([
      msg({ comment_id: "c-1", user_id: "u1", text: "link" }),
      msg({ comment_id: "c-2", user_id: "u2", text: "wow can you also share this with my sister she would love it" }),
      msg({ comment_id: "c-3", user_id: "u3", text: "this is so beautiful" }),
    ]);
    expect(decisionCalls()).toHaveLength(1);
    expect(Object.values(sentComments(decisionCalls()[0]))).toHaveLength(3);
    expect(await commentRow("c-1")).toMatchObject({ label: "wants_link", label_source: "decisions", confidence: 0.93, dm_status: "dry_run" });
    expect(await commentRow("c-2")).toMatchObject({ label: "review", label_source: "decisions", confidence: 0.65, dm_status: "review" });
    expect(await commentRow("c-3")).toMatchObject({ label: "other", label_source: "decisions", dm_status: "skipped" });
  });

  it("passes the Reel's keywords as request phrases, not as a match", async () => {
    await run([msg()]);
    const body = JSON.parse((decisionCalls()[0][1] as RequestInit).body as string);
    expect(JSON.parse(body.input)).toMatchObject({ reel_title: "Test reel", request_phrases: ["link"] });
  });

  it("makes one call per Reel when a batch spans Reels", async () => {
    await addReel("reel-2");
    await run([msg({ comment_id: "c-1", text: "nice shot" }), msg({ comment_id: "c-2", media_id: "reel-2", text: "nice edit" })]);
    expect(decisionCalls()).toHaveLength(2);
  });

  it("makes no call for a comment with no text", async () => {
    await run([msg({ text: "  " })]);
    expect(decisionCalls()).toHaveLength(0);
    expect(await commentRow("c-1")).toMatchObject({ label: "other", label_source: "empty", dm_status: "skipped" });
  });

  const rateLimited = () =>
    Response.json(
      { error: { code: "too_many_requests", message: "Rate limit exceeded for model gemini-decision-1. Please retry in 34s." } },
      { status: 429 },
    );

  it("retries the whole batch later, with no DM and no review, when Gemini rate-limits", async () => {
    decisionsDown = rateLimited();
    const result = await run([msg({ comment_id: "c-1", text: "link plz" }, "a"), msg({ comment_id: "c-2", user_id: "u2", text: "so good" }, "b")]);
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages.map((r) => r.msgId)).toEqual(["a", "b"]);
    for (const r of result.retryMessages) {
      expect(r.delaySeconds).toBeGreaterThanOrEqual(34);
      expect(r.delaySeconds).toBeLessThanOrEqual(64);
    }
    for (const id of ["c-1", "c-2"]) {
      expect(await commentRow(id)).toMatchObject({ dm_status: "pending", last_error: "decisions_retry:429", label: null, dm_sent_at: null });
    }
    expect(await recipients()).toHaveLength(0);
  });

  it("DMs the request once Gemini has room again", async () => {
    decisionsDown = rateLimited();
    await run([msg({}, "first")]);
    decisionsDown = null;
    const result = await run([msg({}, "retry")]);
    expect(result.explicitAcks).toEqual(["retry"]);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "dry_run", label: "wants_link", label_source: "decisions", attempts: 2 });
  });

  it("retries on a 5xx or a network error too", async () => {
    decisionsDown = Response.json({ error: { message: "unavailable" } }, { status: 503 });
    expect((await run([msg({}, "a")])).retryMessages.map((r) => r.msgId)).toEqual(["a"]);
    expect((await commentRow("c-1"))!.last_error).toBe("decisions_retry:503");

    decisionsDown = "network";
    const r = await run([msg({ comment_id: "c-2", user_id: "u2" }, "b")]);
    expect(r.retryMessages).toEqual([{ msgId: "b", delaySeconds: expect.any(Number) }]);
    expect((await commentRow("c-2"))!.last_error).toBe("decisions_retry:network");
  });

  it(`gives up after ${DECISIONS_MAX_ATTEMPTS} attempts and sends the comment to review, with no DM`, async () => {
    // Earlier attempts already failed; this delivery is attempt DECISIONS_MAX_ATTEMPTS.
    await env.DB.prepare(
      `INSERT INTO comments (comment_id, media_id, user_id, text, commented_at, dm_status, attempts, last_error, updated_at)
       VALUES ('c-1', 'reel-1', '1111', 'link plz', ?, 'pending', ?, 'decisions_retry:429', ?)`,
    )
      .bind(Date.now(), DECISIONS_MAX_ATTEMPTS - 1, Date.now())
      .run();
    decisionsDown = rateLimited();
    const result = await run([msg({}, "last")]);
    expect(result.explicitAcks).toEqual(["last"]);
    expect(await commentRow("c-1")).toMatchObject({ label: "review", label_source: "fallback", dm_status: "review", attempts: DECISIONS_MAX_ATTEMPTS });
    expect(await recipients()).toHaveLength(0);
  });

  it("sends the comments to review at once, with no DM, on a non-temporary error", async () => {
    decisionsDown = Response.json({ error: { code: "safety", message: "Request blocked due to safety violations" } }, { status: 400 });
    const result = await run([msg({ comment_id: "c-1", text: "link plz" }, "a"), msg({ comment_id: "c-2", user_id: "u2", text: "so good" }, "b")]);
    expect(result.explicitAcks).toEqual(["a", "b"]);
    for (const id of ["c-1", "c-2"]) {
      expect(await commentRow(id)).toMatchObject({ label: "review", label_source: "fallback", dm_status: "review", dm_sent_at: null });
    }
    expect(await recipients()).toHaveLength(0);
  });

  it("DMs nobody and sends every comment to review when no GEMINI_API_KEY is set", async () => {
    await run([msg({ text: "link plz" })], env);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await commentRow("c-1")).toMatchObject({ label: "review", label_source: "fallback", dm_status: "review" });
    expect(await recipients()).toHaveLength(0);
  });
});

describe("Decisions retry helpers", () => {
  it.each([
    [429, true],
    [500, true],
    [503, true],
    [undefined, true],
    [400, false],
    [403, false],
  ])("status %s is temporary: %s", (status, expected) => {
    expect(isTransientDecisionsError(status)).toBe(expected);
  });

  it("waits what a 429 asks for plus 0–30 s of jitter, a minute by default, at most 5 min", () => {
    expect(decisionsRetryDelay("429 too_many_requests ... Please retry in 34s or upgrade", () => 0)).toBe(34);
    expect(decisionsRetryDelay("Please retry in 33.4s", () => 0.9999)).toBe(64);
    expect(decisionsRetryDelay("503 unavailable", () => 0)).toBe(60);
    expect(decisionsRetryDelay("network: TypeError", () => 0.5)).toBe(75);
    expect(decisionsRetryDelay("Please retry in 900s", () => 0)).toBe(300);
  });
});

describe("retry after a crash", () => {
  it("lets a comment reuse its own DM reservation instead of calling itself a duplicate", async () => {
    // Simulate a crash after the reservation: row back to pending, reservation left behind.
    await env.DB.prepare(
      `INSERT INTO comments (comment_id, media_id, user_id, text, commented_at, dm_status, updated_at)
       VALUES ('c-1', 'reel-1', '1111', 'link plz', ?, 'pending', ?)`,
    ).bind(Date.now(), Date.now()).run();
    await env.DB.prepare("INSERT INTO dm_recipients VALUES ('reel-1', '1111', 'c-1', ?)").bind(Date.now()).run();
    await run([msg()]);
    expect((await commentRow("c-1"))!.dm_status).toBe("dry_run");
  });
  it("reuses the saved Decisions approval when recovering a send, without asking again", async () => {
    // Instagram took the DM, then the worker crashed before markSent: the
    // reconciler put the row back to pending with its Decisions label.
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok-123" }));
    await env.DB.prepare(
      `INSERT INTO comments (comment_id, media_id, user_id, text, commented_at, label, confidence, label_source, dm_status, attempts, last_error, updated_at)
       VALUES ('c-1', 'reel-1', '1111', 'link plz', ?, 'wants_link', 0.91, 'decisions', 'pending', 1, 'reconciler:stuck_sending', ?)`,
    ).bind(Date.now(), Date.now()).run();
    await env.DB.prepare("INSERT INTO dm_recipients VALUES ('reel-1', '1111', 'c-1', ?)").bind(Date.now()).run();
    // Were it asked again, the API would refuse this time.
    decisionsDown = Response.json({ error: { code: "safety", message: "blocked" } }, { status: 400 });
    ig = async () => igResponse(400, { error: { code: 10900, message: "Activity already replied to" } });

    await run([msg({}, "resend")], live);
    expect(decisionCalls()).toHaveLength(0);
    expect(await commentRow("c-1")).toMatchObject({
      dm_status: "sent",
      last_error: "already_replied",
      label: "wants_link",
      label_source: "decisions",
      confidence: 0.91,
      attempts: 2,
    });
  });

  it("still asks the Decisions API about a retaken comment it never approved", async () => {
    await env.DB.prepare(
      `INSERT INTO comments (comment_id, media_id, user_id, text, commented_at, dm_status, attempts, last_error, updated_at)
       VALUES ('c-1', 'reel-1', '1111', 'link plz', ?, 'pending', 1, 'decisions_retry:429', ?)`,
    ).bind(Date.now(), Date.now()).run();
    await run([msg()]);
    expect(decisionCalls()).toHaveLength(1);
    expect((await commentRow("c-1"))!.dm_status).toBe("dry_run");
  });
});

