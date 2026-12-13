import { createExecutionContext, createMessageBatch, createScheduledController, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSummary, CRON_DAILY, CRON_RECONCILE, CRON_SWEEP, reconcile, refreshTokenIfDue, sweep } from "../src/cron";
import worker from "../src/index";
import type { CommentMessage, Env } from "../src/types";
import { addReel, callsTo, commentRow, gemEnv, resetDb, stubFetch } from "./helpers";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function capturingEnv(over: Partial<Env> = {}) {
  const queued: CommentMessage[] = [];
  const q = {
    send: async (b: CommentMessage) => void queued.push(b),
    sendBatch: async (msgs: Iterable<MessageSendRequest<CommentMessage>>) => {
      for (const m of msgs) queued.push(m.body);
    },
  } as unknown as Queue<CommentMessage>;
  return { e: { ...env, COMMENTS_Q: q, ...over } as Env, queued };
}

async function row(id: string, over: { status?: string; updatedAgo?: number; commentedAgo?: number; user?: string; text?: string } = {}) {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO comments (comment_id, media_id, user_id, text, commented_at, dm_status, updated_at)
     VALUES (?, 'reel-1', ?, ?, ?, ?, ?)`,
  )
    .bind(id, over.user ?? `u-${id}`, over.text ?? "link", now - (over.commentedAgo ?? MIN), over.status ?? "pending", now - (over.updatedAgo ?? 0))
    .run();
}

async function consume(messages: CommentMessage[], e: Env = env) {
  const batch = createMessageBatch<CommentMessage>(
    "comments-in",
    messages.map((body, i) => ({ id: `m${i}`, timestamp: Date.now(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, e, ctx);
  return getQueueResult(batch, ctx);
}

const igJson = (body: unknown, status = 200) => Response.json(body, { status });

beforeEach(async () => {
  await resetDb();
  await env.DB.prepare("DELETE FROM dead_letters").run();
  await addReel("reel-1");
});
afterEach(() => vi.restoreAllMocks());

describe("reconciler", () => {
  it("expires pending and sending rows older than 6.5 days", async () => {
    await row("old-p", { commentedAgo: 6.6 * DAY });
    await row("old-s", { status: "sending", commentedAgo: 7 * DAY });
    await row("new", { updatedAgo: 0 });
    const { e } = capturingEnv();
    expect((await reconcile(e, Date.now())).expired).toBe(2);
    expect((await commentRow("old-p"))!.dm_status).toBe("expired");
    expect((await commentRow("old-s"))!.dm_status).toBe("expired");
    expect((await commentRow("new"))!.dm_status).toBe("pending");
  });

  it("moves rows stuck in sending for over 10 min back to pending and requeues them at once", async () => {
    await row("stuck", { status: "sending", updatedAgo: 11 * MIN });
    await row("busy", { status: "sending", updatedAgo: 5 * MIN });
    const { e, queued } = capturingEnv();
    const r = await reconcile(e, Date.now());
    expect(r).toMatchObject({ unstuck: 1, requeued: 1 });
    expect(queued.map((m) => m.comment_id)).toEqual(["stuck"]);
    expect(await commentRow("stuck")).toMatchObject({ dm_status: "pending", last_error: "reconciler:stuck_sending" });
    expect((await commentRow("busy"))!.dm_status).toBe("sending");
  });

  it("requeues pending rows with no message in flight, oldest first, once", async () => {
    await row("p-new", { updatedAgo: 5 * MIN });
    await row("p-old", { updatedAgo: 20 * MIN, commentedAgo: 3 * DAY });
    await row("p-older", { updatedAgo: 20 * MIN, commentedAgo: 4 * DAY });
    const { e, queued } = capturingEnv();
    await reconcile(e, Date.now());
    expect(queued.map((m) => m.comment_id)).toEqual(["p-older", "p-old"]);
    expect(queued[0]).toMatchObject({ media_id: "reel-1", user_id: "u-p-older", text: "link" });

    queued.length = 0;
    await reconcile(e, Date.now());
    expect(queued).toEqual([]);
  });

  it("requeues nothing while paused or when the hourly DM budget is full", async () => {
    await row("p", { updatedAgo: 20 * MIN });
    const { e, queued } = capturingEnv({ DM_PER_HOUR: "0" });
    await reconcile(e, Date.now());
    expect(queued).toEqual([]);

    await env.TOKENS.put("paused", '{"reason":"manual"}');
    const c2 = capturingEnv();
    await reconcile(c2.e, Date.now());
    expect(c2.queued).toEqual([]);
  });

  it("runs from the */15 cron trigger", async () => {
    await row("stuck", { status: "sending", updatedAgo: 11 * MIN });
    const ctrl = createScheduledController({ cron: CRON_RECONCILE, scheduledTime: Date.now() });
    await worker.scheduled(ctrl, env, createExecutionContext());
    expect((await commentRow("stuck"))!.dm_status).not.toBe("sending");
  });
});

describe("killing the consumer mid-batch loses nothing", () => {
  it("recovers claimed-but-unfinished comments and comments whose message expired", async () => {
    // A batch of 4: the consumer finished one, then died. Two were left in
    // `sending` (one after reserving the DM slot); one message expired from
    // the queue while its row was pending.
    stubFetch();
    await consume([{ comment_id: "done", media_id: "reel-1", user_id: "u1", username: null, text: "link", ts: Date.now() }], gemEnv());
    await row("crashed-a", { status: "sending", updatedAgo: 12 * MIN, user: "u2" });
    await row("crashed-b", { status: "sending", updatedAgo: 12 * MIN, user: "u3" });
    await env.DB.prepare("INSERT INTO dm_recipients VALUES ('reel-1', 'u3', 'crashed-b', ?)").bind(Date.now()).run();
    await row("lost-msg", { updatedAgo: 30 * MIN, user: "u4" });

    const { e, queued } = capturingEnv();
    await reconcile(e, Date.now());
    expect(queued.map((m) => m.comment_id).sort()).toEqual(["crashed-a", "crashed-b", "lost-msg"]);

    await consume(queued, gemEnv());
    const { results } = await env.DB.prepare("SELECT comment_id, dm_status FROM comments ORDER BY comment_id").all();
    expect(results).toEqual([
      { comment_id: "crashed-a", dm_status: "dry_run" },
      { comment_id: "crashed-b", dm_status: "dry_run" },
      { comment_id: "done", dm_status: "dry_run" },
      { comment_id: "lost-msg", dm_status: "dry_run" },
    ]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM dm_recipients").first())!.n).toBe(4);
  });

  it("treats Meta's 'already replied' on a resend as sent", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    await row("crashed", { status: "sending", updatedAgo: 12 * MIN, user: "u9" });
    await env.DB.prepare("INSERT INTO dm_recipients VALUES ('reel-1', 'u9', 'crashed', ?)").bind(Date.now()).run();
    const { e, queued } = capturingEnv();
    await reconcile(e, Date.now());

    stubFetch(() => igJson({ error: { code: 10900, message: "Activity already replied to" } }, 400));
    await consume(queued, gemEnv({ DRY_RUN: "false" }));
    expect(await commentRow("crashed")).toMatchObject({ dm_status: "sent", last_error: "already_replied" });
  });
});

describe("expired token pauses cleanly", () => {
  it("one 190 pauses DMs, replies, the sweep and requeueing; nothing is lost", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    const fetchSpy = stubFetch(() => igJson({ error: { code: 190, message: "Session has expired" } }, 401));
    const live = gemEnv({ DRY_RUN: "false" });
    const igCalls = () => callsTo(fetchSpy, "graph.instagram.com").length;

    await consume(
      [
        { comment_id: "a", media_id: "reel-1", user_id: "u1", username: null, text: "link", ts: Date.now() },
        { comment_id: "b", media_id: "reel-1", user_id: "u2", username: null, text: "link", ts: Date.now() },
      ],
      live,
    );
    expect(igCalls()).toBe(1); // b never reached Instagram
    expect(await env.TOKENS.get("paused")).toContain("auth:190");
    expect((await commentRow("a"))!.dm_status).toBe("pending");
    expect((await commentRow("b"))!.dm_status).toBe("pending");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM dm_recipients").first())!.n).toBe(0);

    const { e, queued } = capturingEnv({ DRY_RUN: "false" });
    expect((await reconcile(e, Date.now() + 30 * MIN)).requeued).toBe(0);
    expect((await sweep(e, Date.now())).queued).toBe(0);
    expect(queued).toEqual([]);
    expect(igCalls()).toBe(1);

    // Resume: delete the pause key; the reconciler picks the comments back up.
    await env.TOKENS.delete("paused");
    await reconcile(e, Date.now() + 30 * MIN);
    expect(queued.map((m) => m.comment_id).sort()).toEqual(["a", "b"]);
  });
});

describe("polling sweep", () => {
  const comment = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    text: "link",
    from: { id: `u-${id}`, username: `user_${id}` },
    timestamp: new Date(Date.now() - 10 * MIN).toISOString().replace("Z", "+0000"),
    ...over,
  });

  beforeEach(async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
  });

  it("queues unknown comments and stops at the first page with a known one", async () => {
    await row("known");
    const pages: Record<string, unknown> = {
      first: { data: [comment("n1"), comment("n2")], paging: { next: "https://graph.instagram.com/next-page" } },
      next: {
        data: [
          comment("n3"),
          comment("known"),
          comment("mine", { from: { id: env.IG_USER_ID } }),
          comment("old", { timestamp: new Date(Date.now() - 7 * DAY).toISOString() }),
        ],
        paging: { next: "https://graph.instagram.com/never" },
      },
    };
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("never")) throw new Error("should have stopped");
      return igJson(url.includes("next-page") ? pages.next : pages.first);
    });
    const { e, queued } = capturingEnv();
    expect((await sweep(e, Date.now())).queued).toBe(3);
    expect(queued.map((m) => m.comment_id)).toEqual(["n1", "n2", "n3"]);
    expect(queued[0]).toMatchObject({ media_id: "reel-1", user_id: "u-n1", username: "user_n1" });
    // call 0 lists your new Reels (discovery); call 1 is the first comments page
    expect(String(spy.mock.calls[1][0])).toBe(
      `https://graph.instagram.com/${env.IG_API_VERSION}/reel-1/comments?fields=id,text,username,from,timestamp&limit=50`,
    );
  });

  it("reads at most 10 pages per Reel", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      igJson({ data: [comment(crypto.randomUUID())], paging: { next: "https://graph.instagram.com/more" } }),
    );
    const { e } = capturingEnv();
    await sweep(e, Date.now());
    expect(spy.mock.calls.filter(([u]) => !String(u).includes("/media?fields="))).toHaveLength(10);
  });

  it("pauses on an auth error", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => igJson({ error: { code: 190, message: "expired" } }, 401));
    const { e, queued } = capturingEnv();
    await sweep(e, Date.now());
    expect(queued).toEqual([]);
    expect(await env.TOKENS.get("paused")).toContain("sweep:auth:190");
  });

  it("runs from the hourly cron trigger", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => igJson({ data: [] }));
    await worker.scheduled(createScheduledController({ cron: CRON_SWEEP, scheduledTime: Date.now() }), env, createExecutionContext());
    expect(callsTo(spy, "/media?fields=")).toHaveLength(1);
    expect(callsTo(spy, "/comments")).toHaveLength(1);
  });
});

describe("token refresh", () => {
  it("leaves a token with more than 15 days left alone", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok", expires_at: Date.now() + 30 * DAY }));
    const spy = vi.spyOn(globalThis, "fetch");
    expect((await refreshTokenIfDue(env, Date.now())).refreshed).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ["10 days left", { expires_at: Date.now() + 10 * DAY }],
    ["unknown expiry", {}],
  ])("refreshes with %s and stores the new expiry", async (_name, extra) => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "old-tok", ...extra }));
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      igJson({ access_token: "new-tok", token_type: "bearer", expires_in: 5_184_000 }),
    );
    const now = Date.now();
    expect((await refreshTokenIfDue(env, now)).refreshed).toBe(true);
    expect(String(spy.mock.calls[0][0])).toBe(
      "https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=old-tok",
    );
    expect(JSON.parse((await env.TOKENS.get("ig_token"))!)).toEqual({
      access_token: "new-tok",
      expires_at: now + 5_184_000_000,
      refreshed_at: now,
    });
  });

  it("pauses when Meta rejects the token", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "dead" }));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(igJson({ error: { code: 190, message: "invalid" } }, 400));
    await refreshTokenIfDue(env, Date.now());
    expect(await env.TOKENS.get("paused")).toContain("token_refresh:auth:190");
  });

  it("does not pause on a temporary failure", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(igJson({ error: { message: "down" } }, 503));
    await refreshTokenIfDue(env, Date.now());
    expect(await env.TOKENS.get("paused")).toBeNull();
  });
});

describe("Unified login (graph.facebook.com)", () => {
  const fb = { ...env, IG_GRAPH_HOST: "graph.facebook.com", FB_APP_ID: "app-1", IG_APP_SECRET: "sec" } as Env;

  it("never refreshes or pauses a token with no expiry (a system-user token)", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "EAA-system" }));
    const spy = vi.spyOn(globalThis, "fetch");
    expect((await refreshTokenIfDue(fb, Date.now())).refreshed).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(await env.TOKENS.get("paused")).toBeNull();
  });

  it("renews a 60-day user token near expiry with fb_exchange_token", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "EAA-old", expires_at: Date.now() + 10 * DAY }));
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(igJson({ access_token: "EAA-new", expires_in: 5_184_000 }));
    const now = Date.now();
    expect((await refreshTokenIfDue(fb, now)).refreshed).toBe(true);
    expect(String(spy.mock.calls[0][0])).toBe(
      `https://graph.facebook.com/${env.IG_API_VERSION}/oauth/access_token?grant_type=fb_exchange_token&client_id=app-1&client_secret=sec&fb_exchange_token=EAA-old`,
    );
    expect(JSON.parse((await env.TOKENS.get("ig_token"))!)).toMatchObject({ access_token: "EAA-new", expires_at: now + 5_184_000_000 });
  });

  it("reads Reels and comments from graph.facebook.com", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "EAA-system" }));
    const spy = stubFetch((url) => (url.includes("/media?") ? Response.json({ data: [] }) : Response.json({ data: [] })));
    await sweep(fb, Date.now());
    const urls = spy.mock.calls.map(([u]) => String(u instanceof Request ? u.url : u));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.startsWith(`https://graph.facebook.com/${env.IG_API_VERSION}/`))).toBe(true);
  });
});

describe("daily summary", () => {
  it("counts the last 24 h and what needs attention", async () => {
    const now = Date.now();
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "t", expires_at: now + 5 * DAY }));
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, dm_sent_at, reply_status, updated_at) VALUES ('s1','reel-1','a',?, 'sent', ?, 'sent', ?)`).bind(now, now - 1000, now),
      env.DB.prepare(`INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, dm_sent_at, updated_at) VALUES ('d1','reel-1','b',?, 'dry_run', ?, ?)`).bind(now, now - 1000, now),
      env.DB.prepare(`INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, updated_at) VALUES ('r1','reel-1','c',?, 'review', ?)`).bind(now, now),
      env.DB.prepare(`INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, updated_at) VALUES ('p1','reel-1','d',?, 'pending', ?)`).bind(now - 13 * 3600_000, now),
      env.DB.prepare(`INSERT INTO dead_letters (queue, body, received_at) VALUES ('comments-dlq', '{}', ?)`).bind(now),
    ]);
    expect(await buildSummary(env, now)).toEqual({
      dm_sent_24h: 1,
      dm_dry_run_24h: 1,
      replies_24h: 1,
      review_open: 1,
      failed_24h: 0,
      pending: 1,
      oldest_pending_hours: 13,
      dead_letters_open: 1,
      token_days_left: 5,
      paused: null,
    });
  });

  it("sends the summary to Telegram when configured", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "t", expires_at: Date.now() + 40 * DAY }));
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(igJson({ ok: true }));
    const e = { ...env, TELEGRAM_BOT_TOKEN: "bot123", TELEGRAM_CHAT_ID: "42" } as Env;
    await worker.scheduled(createScheduledController({ cron: CRON_DAILY, scheduledTime: Date.now() }), e, createExecutionContext());
    const call = spy.mock.calls.find(([u]) => String(u).includes("api.telegram.org"))!;
    expect(String(call[0])).toBe("https://api.telegram.org/botbot123/sendMessage");
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.chat_id).toBe("42");
    expect(body.text).toMatch(/^insta-dm: Daily summary: 0 DMs sent/);
  });
});

describe("dead-letter queues", () => {
  it("copies dead messages into D1 and acks them", async () => {
    const batch = createMessageBatch("comments-dlq", [
      { id: "d1", timestamp: Date.now(), attempts: 6, body: { comment_id: "c-9", media_id: "reel-1" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["d1"]);
    const dl = await env.DB.prepare("SELECT * FROM dead_letters").first();
    expect(dl).toMatchObject({ queue: "comments-dlq", comment_id: "c-9", attempts: 6, replayed_at: null });
    expect(JSON.parse(dl!.body as string)).toEqual({ comment_id: "c-9", media_id: "reel-1" });
  });
});
