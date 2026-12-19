/** What Meta's App Review looks at (docs/APP_REVIEW.md): retention, the DM's footer, comments without a webhook, the login address. */
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiActivity, ApiCheck, ApiMe } from "../src/api-types";
import { CRON_DAILY, runCron } from "../src/cron";
import { DM_FOOTER, MAX_DM_CHARS, withFooter } from "../src/dm-text";
import worker from "../src/index";
import { sessionValue } from "../src/onboarding";
import { eraseOldComments, KEEP_COMMENTS_DAYS } from "../src/retention";
import type { CommentMessage, Env } from "../src/types";
import { resetReelCache } from "../src/webhook";
import { addReel, callsTo, commentRow, resetDb, stubFetch } from "./helpers";

const ORIGIN = "https://worker.test";
const A = "17841400000000001";
const DAY = 24 * 3600_000;

/** route: "GET /api/me" */
async function call(route: string, body?: unknown, e: Env = env) {
  const [method, path] = route.split(" ");
  const headers = { origin: ORIGIN, cookie: `mdm_session=${await sessionValue(env, { ig_user_id: A, connected_at: 1000 })}` };
  const req = new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, e, createExecutionContext());
}

async function addComment(id: string, daysAgo: number) {
  await env.DB.prepare(
    `INSERT INTO comments (comment_id, media_id, user_id, username, text, reply_text, commented_at, dm_status, dm_sent_at, updated_at)
     VALUES (?, 'reel-a', ?, 'fan', 'link plz', 'Sent!', ?, 'sent', 1, 1)`,
  )
    .bind(id, `u-${id}`, Date.now() - daysAgo * DAY)
    .run();
}

const left = () => env.DB.prepare("SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM dead_letters) AS dead_letters").first();

function capture(over: Partial<Env> = {}) {
  const queued: CommentMessage[] = [];
  const q = { sendBatch: async (m: Iterable<{ body: CommentMessage }>) => void queued.push(...[...m].map((x) => x.body)) } as unknown as Queue<CommentMessage>;
  return { e: { ...env, COMMENTS_Q: q, ...over } as Env, queued };
}

beforeEach(async () => {
  await resetDb();
  for (const t of ["accounts", "dead_letters", "daily_usage", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  resetReelCache();
  await env.DB.prepare(
    "INSERT INTO accounts (ig_user_id, app_user_id, username, access_token, webhooks_subscribed, connected_at, updated_at) VALUES (?, 'app-a', 'user.a', 'token-a', 1, 1000, 1000)",
  )
    .bind(A)
    .run();
  await addReel("reel-a");
  await env.DB.prepare("UPDATE reels SET ig_user_id = ? WHERE media_id = 'reel-a'").bind(A).run();
});
afterEach(() => vi.restoreAllMocks());

describe("comments after 90 days", () => {
  it("lose their text and author, and still count", async () => {
    await addComment("old", KEEP_COMMENTS_DAYS + 1);
    await addComment("recent", KEEP_COMMENTS_DAYS - 1);
    expect((await eraseOldComments(env, Date.now())).comments).toBe(1);
    expect(await commentRow("old")).toMatchObject({ user_id: "", username: null, text: null, reply_text: null, dm_status: "sent" });
    expect(await commentRow("recent")).toMatchObject({ user_id: "u-recent", username: "fan", text: "link plz", reply_text: "Sent!" });
    expect((await eraseOldComments(env, Date.now())).comments).toBe(0); // not again every night

    const { comments } = (await (await call("GET /api/reels/reel-a/comments")).json()) as ApiActivity;
    expect(comments.map((c) => [c.id, c.erased])).toEqual([["recent", false], ["old", true]]);
    expect(JSON.stringify(comments)).not.toContain("u-recent"); // the ID stays on the server
  });

  it("take thread summaries and dead letters with them", async () => {
    // "old" was saved today, and its first comment isn't in our table: its age is what counts.
    for (const [id, days] of [["old", 100], ["recent", 10]] as const) {
      await env.DB.prepare("INSERT INTO threads (root_comment_id, media_id, summary, summary_through, summarized_count, oldest_at, updated_at) VALUES (?, 'reel-a', 's', 1, 1, ?, ?)")
        .bind(id, Date.now() - days * DAY, Date.now())
        .run();
    }
    for (const days of [100, 10]) await env.DB.prepare("INSERT INTO dead_letters (queue, body, received_at) VALUES ('comments-dlq', '{}', ?)").bind(Date.now() - days * DAY).run();
    expect(await eraseOldComments(env, Date.now())).toMatchObject({ threads: 1, dead_letters: 1 });
    expect(await env.DB.prepare("SELECT root_comment_id FROM threads").first("root_comment_id")).toBe("recent");
  });

  it("is done by the daily cron, whatever else fails there", async () => {
    stubFetch(() => Response.json({}));
    await addComment("old", 100);
    await runCron(CRON_DAILY, env, Date.now());
    expect((await commentRow("old"))!.text).toBeNull();
  });
});

it("disconnecting also deletes the account's dead letters, and nobody else's", async () => {
  stubFetch(() => Response.json({ success: true }));
  for (const id of [A, "17841400000000002"]) {
    await env.DB.prepare("INSERT INTO dead_letters (queue, body, received_at) VALUES ('comments-dlq', ?, 1)").bind(JSON.stringify({ comment_id: "c", text: "hi", account_id: id })).run();
  }
  await call("POST /account/disconnect");
  expect(await left()).toMatchObject({ accounts: 0, dead_letters: 1 });
});

describe("the DM's footer", () => {
  it("is added unless there is no room or it is off", () => {
    expect(withFooter("Hi", true)).toBe(`Hi\n\n${DM_FOOTER}`);
    expect(withFooter("Hi", false)).toBe("Hi");
    expect(withFooter("", true)).toBe("");
    expect(withFooter("x".repeat(MAX_DM_CHARS), true)).toHaveLength(MAX_DM_CHARS);
    const full = "x".repeat(MAX_DM_CHARS - DM_FOOTER.length - 2);
    expect(withFooter(`${full} `, true)).toBe(withFooter(full, true)); // sent as previewed
  });

  it("is on at first, and the creator can turn it off", async () => {
    const on = async () => ((await (await call("GET /api/me")).json()) as ApiMe).settings.dm_footer;
    expect(await on()).toBe(true);
    expect((await call("PUT /api/settings", { dm_footer: false })).status).toBe(200);
    expect(await on()).toBe(false);
    expect((await call("PUT /api/settings", { dm_footer: "no" })).status).toBe(400);
  });

  it("always fits: the dashboard refuses a message that leaves no room", async () => {
    const save = (n: number) => call("PUT /api/reels/reel-a/cta", { enabled: true, dm_message: "x".repeat(n) });
    expect((await save(MAX_DM_CHARS)).status).toBe(400);
    expect((await save(MAX_DM_CHARS - DM_FOOTER.length - 2)).status).toBe(200);
    await call("PUT /api/settings", { dm_footer: false });
    expect((await save(MAX_DM_CHARS)).status).toBe(200); // no footer, no room kept for it
  });

  it("fits on the admin API too, by the setting of the Reel's account", async () => {
    const save = async () => {
      const body = JSON.stringify({ media_id: "reel-a", dm_template: "x".repeat(MAX_DM_CHARS) });
      const req = new Request(`${ORIGIN}/admin/reels`, { method: "POST", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` }, body });
      return (await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, env, createExecutionContext())).status;
    };
    expect(await save()).toBe(400);
    await env.DB.prepare("UPDATE accounts SET dm_footer = 0").run();
    expect(await save()).toBe(200);
  });
});

describe("Check for new comments", () => {
  const check = (e: Env) => call("POST /api/reels/reel-a/check", {}, e);
  const at = new Date().toISOString();

  it("queues new comments of this Reel, with the account's own token", async () => {
    await addComment("known", 1);
    const spy = stubFetch(() =>
      Response.json({ data: [
        { id: "new", text: "link plz", timestamp: at, from: { id: "u9", username: "fan9" } },
        { id: "mine", text: "thanks all", timestamp: at, from: { id: A, username: "user.a" } },
        { id: "hidden", text: "me too", timestamp: at },
        { id: "mine-hidden", text: "welcome", timestamp: at, username: "user.a" },
        { id: "known", text: "link plz", timestamp: at, from: { id: "u-known", username: "fan" } },
      ] }),
    );
    const { e, queued } = capture();
    expect((await (await check(e)).json()) as ApiCheck).toEqual({ found: 1, no_author: 1, partial: false });
    expect(queued).toMatchObject([{ comment_id: "new", media_id: "reel-a", user_id: "u9", account_id: A }]);
    expect(callsTo(spy, "graph.facebook.com").length).toBe(1);
  });

  it("keeps what it found when a later page fails", async () => {
    const page = { data: [{ id: "new", text: "link plz", timestamp: at, from: { id: "u9", username: "fan9" } }], paging: { next: "https://graph.facebook.com/next-page" } };
    stubFetch((url) => (url.includes("next-page") ? Response.json({ error: { message: "down" } }, { status: 500 }) : Response.json(page)));
    const { e, queued } = capture();
    expect((await (await check(e)).json()) as ApiCheck).toEqual({ found: 1, no_author: 0, partial: true });
    expect(queued).toHaveLength(1);
  });

  it("says why it can't", async () => {
    const { e } = capture();
    stubFetch(() => Response.json({ error: { message: "down" } }, { status: 500 }));
    expect((await check(e)).status).toBe(502);
    await env.DB.prepare("UPDATE accounts SET paused_at = 1, paused_by = 'creator'").run();
    expect((await check(e)).status).toBe(409);
    await env.DB.prepare("UPDATE accounts SET paused_at = NULL, paused_by = NULL").run();
    await env.DB.prepare("UPDATE reels SET enabled = 0").run();
    expect((await check(e)).status).toBe(409);
  });
});

describe("behind the insta.makable.tech proxy", () => {
  const viaProxy = (path: string, init: RequestInit = {}, e: Env = { ...env, PUBLIC_ORIGIN: "https://insta.makable.tech" } as Env) =>
    worker.fetch(new Request(`https://insta-dm.someone.workers.dev${path}`, { redirect: "manual", ...init }) as Request<unknown, IncomingRequestCfProperties>, e, createExecutionContext());

  it("sends Meta the address registered with it", async () => {
    const to = new URL((await viaProxy("/auth/instagram")).headers.get("location")!);
    expect(to.searchParams.get("redirect_uri")).toBe("https://insta.makable.tech/auth/instagram/callback");
  });

  it("never takes another host from the path", async () => {
    const res = await viaProxy("//evil.test/auth/instagram");
    expect([res.status, res.headers.get("location")]).toEqual([404, null]);
  });

  it("accepts changes from the dashboard there, and from nowhere else", async () => {
    const cookie = `mdm_session=${await sessionValue(env, { ig_user_id: A, connected_at: 1000 })}`;
    const put = (origin: string) => viaProxy("/api/settings", { method: "PUT", headers: { cookie, origin }, body: JSON.stringify({ dm_per_hour: 7 }) });
    expect((await put("https://insta.makable.tech")).status).toBe(200);
    expect((await put("https://evil.test")).status).toBe(403);
  });
});

it("asks Meta for comment notifications only", async () => {
  const { WEBHOOK_FIELDS } = await import("../src/onboarding");
  expect(WEBHOOK_FIELDS).toBe("comments"); // /connect and the privacy policy say we don't read the inbox
});
