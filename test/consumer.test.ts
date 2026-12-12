import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

async function run(messages: ReturnType<typeof msg>[], e: Env = env) {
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

const live = { ...env, DRY_RUN: "false" } as Env;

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
  it("records a dry-run DM for a link request", async () => {
    await run([msg()]);
    const row = await commentRow("c-1");
    expect(row).toMatchObject({ label: "wants_link", confidence: 1, label_source: "keyword", dm_status: "dry_run" });
    expect(row!.dm_sent_at).toBeTypeOf("number");
    expect(await recipients()).toHaveLength(1);
  });

  it.each([
    ["amazing video bhai", "skipped", "other"],
    ["check my profile 🔥", "skipped", "spam"],
    ["which camera do you use?", "skipped", "question"],
    ["I watched this three times, can you please share the link with me", "review", "review"],
  ])("%j → %s (%s)", async (text, status, label) => {
    await run([msg({ text })]);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: status, label, dm_sent_at: null });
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
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(igResponse(200));
    const result = await run([msg({}, "m")], live);
    expect(result.explicitAcks).toEqual(["m"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://graph.instagram.com/${env.IG_API_VERSION}/${env.IG_USER_ID}/messages`);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer tok-123");
    expect(JSON.parse(init.body as string)).toEqual({
      recipient: { comment_id: "c-1" },
      message: { text: "Here is the link: https://example.com" },
    });
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "sent" });
  });

  it("treats 'already replied' as sent", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(igResponse(400, { error: { code: 10900, message: "Activity already replied to" } }));
    await run([msg()], live);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "sent", last_error: "already_replied" });
  });

  it("retries in 5–15 min on a Meta rate limit and frees the reservation", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(igResponse(400, { error: { code: 613, message: "Calls within one hour exceeded" } }));
    const result = await run([msg({}, "m")], live);
    const delay = result.retryMessages[0].delaySeconds!;
    expect(delay).toBeGreaterThanOrEqual(300);
    expect(delay).toBeLessThan(900);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "pending", last_error: "rate_limited:613" });
    expect(await recipients()).toHaveLength(0);
  });

  it("backs off on a 5xx or network error", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connection reset"));
    const result = await run([msg({}, "m")], live);
    expect(result.retryMessages[0].delaySeconds).toBeGreaterThanOrEqual(30);
    expect((await commentRow("c-1"))!.dm_status).toBe("pending");
  });

  it("pauses all sending on an expired token, then holds later DMs without calling Instagram", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(igResponse(401, { error: { code: 190, error_subcode: 463, message: "Session has expired" } }));
    const first = await run([msg({}, "a")], live);
    expect(first.retryMessages).toEqual([{ msgId: "a", delaySeconds: 900 }]);
    expect(JSON.parse((await env.TOKENS.get("paused"))!)).toMatchObject({ reason: "auth:190" });

    const second = await run([msg({ comment_id: "c-2", user_id: "2222" }, "b")], live);
    expect(second.retryMessages).toEqual([{ msgId: "b", delaySeconds: 900 }]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await commentRow("c-2")).toMatchObject({ dm_status: "pending", last_error: "paused" });
  });

  it("pauses when there is no access token in KV", async () => {
    await env.TOKENS.delete("ig_token");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await run([msg()], live);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse((await env.TOKENS.get("paused"))!)).toMatchObject({ reason: "no_access_token" });
  });

  it("marks a deleted comment failed and lets the user's next comment get the DM", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(igResponse(400, { error: { code: 100, error_subcode: 33, message: "Object does not exist" } }))
      .mockResolvedValueOnce(igResponse(200));
    const result = await run([msg({}, "m"), msg({ comment_id: "c-2" }, "n")], live);
    expect(result.explicitAcks).toEqual(["m", "n"]);
    expect((await commentRow("c-1"))!.dm_status).toBe("failed");
    expect((await commentRow("c-2"))!.dm_status).toBe("sent");
  });

  it("records Meta's usage header so budget retries slow down", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      igResponse(200, {}, { "x-app-usage": JSON.stringify({ call_count: 91, total_time: 3, total_cputime: 2 }) }),
    );
    await run([msg()], live);
    expect(await env.TOKENS.get("ig_usage_high")).toBe("91");
  });
});

describe("Decisions API for unclear comments (Gemini mocked)", () => {
  const withKey = { ...env, GEMINI_API_KEY: "gem-key" } as Env;

  function decisionsReturning(answers: Record<string, { choice: string; wants_link: number }>) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("/v1beta/decisions");
      const out = Object.fromEntries(
        Object.entries(answers).map(([k, a]) => [
          k,
          { type: "choice", choice: a.choice, probabilities: { wants_link: a.wants_link, other: 1 - a.wants_link, question: 0, spam: 0 }, confidence: 0.9 },
        ]),
      );
      return Response.json({ answers: out });
    });
  }

  it("sends only unclear comments, in one call per Reel, and applies the thresholds", async () => {
    const spy = decisionsReturning({
      q0: { choice: "wants_link", wants_link: 0.93 },
      q1: { choice: "wants_link", wants_link: 0.65 },
      q2: { choice: "other", wants_link: 0.02 },
    });
    await run(
      [
        msg({ comment_id: "kw", user_id: "u0", text: "link" }), // keyword rule, no API call
        msg({ comment_id: "c-1", user_id: "u1", text: "where can I get the full itinerary you followed in this video" }),
        msg({ comment_id: "c-2", user_id: "u2", text: "wow can you also share this with my sister she would love it" }),
        msg({ comment_id: "c-3", user_id: "u3", text: "this is so beautiful" }),
      ],
      withKey,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const body = JSON.parse((spy.mock.calls[0][1] as RequestInit).body as string);
    expect(Object.values(JSON.parse(body.input).comments)).toHaveLength(3);

    expect(await commentRow("kw")).toMatchObject({ label: "wants_link", label_source: "keyword", dm_status: "dry_run" });
    expect(await commentRow("c-1")).toMatchObject({ label: "wants_link", label_source: "decisions", confidence: 0.93, dm_status: "dry_run" });
    expect(await commentRow("c-2")).toMatchObject({ label: "review", label_source: "decisions", confidence: 0.65, dm_status: "review" });
    expect(await commentRow("c-3")).toMatchObject({ label: "other", label_source: "decisions", dm_status: "skipped" });
  });

  it("makes one call per Reel when a batch spans Reels", async () => {
    await addReel("reel-2");
    const spy = decisionsReturning({ q0: { choice: "other", wants_link: 0.1 } });
    await run(
      [
        msg({ comment_id: "c-1", text: "nice shot" }),
        msg({ comment_id: "c-2", media_id: "reel-2", text: "nice edit" }),
      ],
      withKey,
    );
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("makes no call when every comment is decided by keywords", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await run([msg({ text: "link" }), msg({ comment_id: "c-2", user_id: "u2", text: "check my profile" })], withKey);
    expect(spy).not.toHaveBeenCalled();
  });

  it("sends unclear comments to review when the API fails, without holding up keyword DMs", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: { code: 429, message: "RESOURCE_EXHAUSTED" } }, { status: 429 }));
    const result = await run(
      [msg({ comment_id: "kw", text: "link" }, "a"), msg({ comment_id: "c-1", user_id: "u1", text: "so good" }, "b")],
      withKey,
    );
    expect(result.explicitAcks).toEqual(["a", "b"]);
    expect((await commentRow("kw"))!.dm_status).toBe("dry_run");
    expect(await commentRow("c-1")).toMatchObject({ label: "review", label_source: "fallback", dm_status: "review" });
  });

  it("keeps keyword labels when no GEMINI_API_KEY is set", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await run([msg({ text: "so good" })]);
    expect(spy).not.toHaveBeenCalled();
    expect(await commentRow("c-1")).toMatchObject({ label: "other", label_source: "keyword", dm_status: "skipped" });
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
});
