import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAdmin } from "../src/admin";
import worker from "../src/index";
import type { CommentMessage, Env, ReplyMessage } from "../src/types";
import { addReel, commentRow, resetDb } from "./helpers";

const DAY = 24 * 3600_000;

function fakeQueues() {
  const comments: CommentMessage[] = [];
  const replies: ReplyMessage[] = [];
  const q = <T,>(sink: T[]) =>
    ({
      send: async (b: T) => void sink.push(b),
      sendBatch: async (msgs: Iterable<MessageSendRequest<T>>) => {
        for (const m of msgs) sink.push(m.body);
      },
    }) as unknown as Queue<T>;
  return { e: { ...env, COMMENTS_Q: q(comments), REPLIES_Q: q(replies) } as Env, comments, replies };
}

async function call(method: string, path: string, body?: unknown, e: Env = env, token = env.ADMIN_TOKEN) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await handleAdmin(
    new Request(`https://worker.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    e,
  );
  return { status: res.status, data: (await res.json()) as any };
}

async function reviewRow(id: string, text = "I watched three times can you please share the link with me", ago = 3600_000) {
  await env.DB.prepare(
    `INSERT INTO comments (comment_id, media_id, user_id, username, text, commented_at, label, label_source, dm_status, updated_at)
     VALUES (?, 'reel-1', ?, 'fan', ?, ?, 'review', 'decisions', 'review', ?)`,
  )
    .bind(id, `u-${id}`, text, Date.now() - ago, Date.now())
    .run();
}

beforeEach(async () => {
  await resetDb();
  await env.DB.prepare("DELETE FROM dead_letters").run();
  await addReel("reel-1");
});

describe("auth", () => {
  it("rejects a missing or wrong token", async () => {
    expect((await call("GET", "/admin/stats", undefined, env, "")).status).toBe(401);
    expect((await call("GET", "/admin/stats", undefined, env, "nope")).status).toBe(401);
  });
  it("answers 503 when ADMIN_TOKEN isn't configured", async () => {
    expect((await call("GET", "/admin/stats", undefined, { ...env, ADMIN_TOKEN: undefined } as Env)).status).toBe(503);
  });
  it("404s unknown routes and is reachable through the Worker", async () => {
    expect((await call("GET", "/admin/nope")).status).toBe(404);
    const res = await worker.fetch(
      new Request("https://worker.test/admin/reels", { headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` } }),
      env,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
  });
  it("rejects a body that isn't a JSON object", async () => {
    const res = await handleAdmin(
      new Request("https://worker.test/admin/reels", { method: "POST", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` }, body: "[1]" }),
      env,
    );
    expect(res.status).toBe(400);
  });
});

describe("reels", () => {
  it("adds a Reel, lists it with parsed fields, and updates only what's sent", async () => {
    const created = await call("POST", "/admin/reels", {
      media_id: "reel-2",
      title: "Goa stays",
      keywords: ["link", " goa "],
      dm_template: "Here you go: https://example.com/goa",
      faq: { best_month: "October to March" },
      public_reply_rate: 0.6,
    });
    expect(created.status).toBe(200);
    expect(created.data).toMatchObject({
      created: true,
      reel: { media_id: "reel-2", keywords: ["link", "goa"], faq: { best_month: "October to March" }, public_reply_rate: 0.6, enabled: true },
    });

    const updated = await call("POST", "/admin/reels", { media_id: "reel-2", public_reply_rate: 0.3 });
    expect(updated.data).toMatchObject({
      created: false,
      reel: { title: "Goa stays", dm_template: "Here you go: https://example.com/goa", public_reply_rate: 0.3 },
    });

    const withScript = await call("POST", "/admin/reels", { media_id: "reel-2", script: "  Goa mein 3 din, 5 stays.  " });
    expect(withScript.data.reel).toMatchObject({ script: "Goa mein 3 din, 5 stays.", public_reply_rate: 0.3 });
    const kept = await call("POST", "/admin/reels", { media_id: "reel-2", title: "Goa stays 2" });
    expect(kept.data.reel.script).toBe("Goa mein 3 din, 5 stays.");
    expect((await call("POST", "/admin/reels", { media_id: "reel-2", script: null })).data.reel.script).toBeNull();

    const list = await call("GET", "/admin/reels");
    expect(list.data.reels.map((r: { media_id: string }) => r.media_id).sort()).toEqual(["reel-1", "reel-2"]);
  });

  it.each([
    [{ keywords: ["link"], dm_template: "x" }, "media_id"],
    [{ media_id: "new", keywords: ["link"] }, "keywords and dm_template"],
    [{ media_id: "new", keywords: "link", dm_template: "x" }, "keywords"],
    [{ media_id: "new", keywords: ["link"], dm_template: "x".repeat(1001) }, "1000"],
    [{ media_id: "reel-1", public_reply_rate: 2 }, "public_reply_rate"],
    [{ media_id: "reel-1", enabled: "yes" }, "enabled"],
    [{ media_id: "reel-1", script: 5 }, "script"],
    [{ media_id: "reel-1", script: "x".repeat(4001) }, "at most 4000"],
    [{ media_id: "reel-1", max_thread_replies: 0 }, "max_thread_replies"],
    [{ media_id: "reel-1", max_thread_replies: 2.5 }, "max_thread_replies"],
    [{ media_id: "reel-1", max_thread_replies: 51 }, "max_thread_replies"],
  ])("rejects %o", async (body, msg) => {
    const r = await call("POST", "/admin/reels", body);
    expect(r.status).toBe(400);
    expect(r.data.error).toContain(msg);
  });

  it("sets max_thread_replies, keeps it when left out and resets it with null", async () => {
    expect((await call("POST", "/admin/reels", { media_id: "reel-1", max_thread_replies: 5 })).data.reel.max_thread_replies).toBe(5);
    expect((await call("POST", "/admin/reels", { media_id: "reel-1", title: "New title" })).data.reel.max_thread_replies).toBe(5);
    await env.DB.prepare("UPDATE reels SET max_thread_replies = 1 WHERE media_id = 'reel-1'").run();
    expect((await call("POST", "/admin/reels", { media_id: "reel-1", title: "Again" })).data.reel.max_thread_replies).toBe(1);
    expect((await call("POST", "/admin/reels", { media_id: "reel-1", max_thread_replies: null })).data.reel.max_thread_replies).toBeNull();
  });

  it("disables and re-enables a Reel", async () => {
    expect((await call("POST", "/admin/reels/reel-1/disable")).data.reel.enabled).toBe(false);
    expect((await call("POST", "/admin/reels/reel-1/enable")).data.reel.enabled).toBe(true);
    expect((await call("POST", "/admin/reels/missing/disable")).status).toBe(404);
  });
});

describe("review", () => {
  it("lists comments waiting for review, oldest first, with time left to DM", async () => {
    await reviewRow("r-new", "x", 3600_000);
    await reviewRow("r-old", "y", 2 * DAY);
    await reviewRow("r-expired", "z", 7 * DAY);
    const { data } = await call("GET", "/admin/review");
    expect(data.review.map((r: { comment_id: string }) => r.comment_id)).toEqual(["r-old", "r-new"]);
    expect(data.review[0]).toMatchObject({ reel_title: "Test reel", username: "fan", text: "y", hours_left_to_dm: 107 });
  });

  it("skips a comment", async () => {
    await reviewRow("r1");
    expect((await call("POST", "/admin/review/r1", { action: "skip" })).data).toEqual({ comment_id: "r1", dm_status: "skipped" });
    expect(await commentRow("r1")).toMatchObject({ dm_status: "skipped", reply_status: "skipped" });
    expect((await call("POST", "/admin/review/r1", { action: "skip" })).status).toBe(409);
  });

  it("approves a comment: it is queued and gets the DM without being classified again", async () => {
    await reviewRow("r1");
    const { e, comments } = fakeQueues();
    const r = await call("POST", "/admin/review/r1", { action: "dm" }, e);
    expect(r.data).toEqual({ comment_id: "r1", dm_status: "pending", queued: true });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ comment_id: "r1", media_id: "reel-1", user_id: "u-r1" });

    // The long comment would go to review again if classified; approval skips that.
    const batch = createMessageBatch<CommentMessage>("comments-in", [{ id: "m", timestamp: Date.now(), attempts: 1, body: comments[0] }]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    await getQueueResult(batch, ctx);
    expect(await commentRow("r1")).toMatchObject({ dm_status: "dry_run", label: "wants_link", label_source: "manual" });
  });

  it("refuses to approve a comment too old to DM, or one not in review", async () => {
    await reviewRow("old", "x", 6.6 * DAY);
    expect((await call("POST", "/admin/review/old", { action: "dm" })).status).toBe(409);
    expect((await call("POST", "/admin/review/missing", { action: "dm" })).status).toBe(409);
  });

  it("rejects an unknown action", async () => {
    await reviewRow("r1");
    expect((await call("POST", "/admin/review/r1", { action: "maybe" })).status).toBe(400);
  });
});

describe("kill switch", () => {
  it("pauses and resumes", async () => {
    const p = await call("POST", "/admin/pause", { reason: "going on holiday" });
    expect(p.data.paused.reason).toBe("admin:going on holiday");
    expect(JSON.parse((await env.TOKENS.get("paused"))!).reason).toBe("admin:going on holiday");

    const r = await call("POST", "/admin/resume");
    expect(r.data).toMatchObject({ resumed: true, was: { reason: "admin:going on holiday" } });
    expect(await env.TOKENS.get("paused")).toBeNull();
  });
});

describe("sweep on demand", () => {
  it("runs the sweep and reports what it queued; with no token it queues nothing", async () => {
    await env.TOKENS.delete("ig_token");
    expect(await call("POST", "/admin/sweep")).toMatchObject({ status: 200, data: { queued: 0 } });
  });

  it("needs the admin token", async () => {
    expect((await call("POST", "/admin/sweep", undefined, env, "wrong")).status).toBe(401);
  });
});

describe("stats", () => {
  it("reports counts, budget, dead letters and the 24 h summary", async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, dm_sent_at, reply_status, updated_at) VALUES ('a','reel-1','u1',?, 'dry_run', ?, 'dry_run', ?)`).bind(now, now - 1000, now),
      env.DB.prepare(`INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, updated_at) VALUES ('b','reel-1','u2',?, 'skipped', ?)`).bind(now, now),
      env.DB.prepare(`INSERT INTO dead_letters (queue, body, received_at) VALUES ('replies-dlq', '{}', ?)`).bind(now),
    ]);
    const { data } = await call("GET", "/admin/stats?hours=6");
    expect(data).toMatchObject({
      window_hours: 6,
      dm_status: { dry_run: 1, skipped: 1 },
      reply_status: { dry_run: 1, pending: 1 },
      dms_last_hour: 1,
      dm_budget_left: 599,
      dead_letters: { "replies-dlq": 1 },
      dry_run: true,
      summary_24h: { dm_dry_run_24h: 1, dead_letters_open: 1 },
    });
  });
});

describe("dead letters", () => {
  async function dead(queue: string, body: unknown) {
    await env.DB.prepare("INSERT INTO dead_letters (queue, body, received_at) VALUES (?, ?, ?)")
      .bind(queue, typeof body === "string" ? body : JSON.stringify(body), Date.now())
      .run();
  }

  it("replays each message to its own queue, once", async () => {
    await dead("comments-dlq", { comment_id: "c1", media_id: "reel-1", user_id: "u", username: null, text: "link", ts: 1 });
    await dead("replies-dlq", { comment_id: "c2" });
    await dead("comments-dlq", "not json");
    const { e, comments, replies } = fakeQueues();

    const first = await call("POST", "/admin/replay-dlq", {}, e);
    expect(first.data).toMatchObject({ replayed: { comments: 1, replies: 1 }, remaining: 1 });
    expect(first.data.unreadable).toHaveLength(1);
    expect(comments.map((c) => c.comment_id)).toEqual(["c1"]);
    expect(replies).toEqual([{ comment_id: "c2" }]);

    const second = await call("POST", "/admin/replay-dlq", {}, e);
    expect(second.data.replayed).toEqual({ comments: 0, replies: 0 });
  });

  it("discards dead messages", async () => {
    await dead("comments-dlq", { comment_id: "c1" });
    await dead("replies-dlq", { comment_id: "c2" });
    expect((await call("POST", "/admin/discard-dlq", { limit: 1 })).data).toEqual({ discarded: 1, remaining: 1 });
    expect((await call("POST", "/admin/discard-dlq")).data).toEqual({ discarded: 1, remaining: 0 });
  });

  it("validates limit", async () => {
    expect((await call("POST", "/admin/replay-dlq", { limit: 0 })).status).toBe(400);
    expect((await call("POST", "/admin/replay-dlq", { limit: 101 })).status).toBe(400);
  });
});
