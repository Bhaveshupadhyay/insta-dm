import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleComments } from "../src/consumer";
import type { AnalyzeMessage, CommentMessage, Env } from "../src/types";
import { addReel, callsTo, commentRow, gemEnv, resetDb, stubFetch } from "./helpers";

const HOUR = 60 * 60_000;
const queued: string[] = [];
const e = () => gemEnv({ ANALYZE_Q: { send: async (m: AnalyzeMessage) => void queued.push(m.media_id) } }) as Env;
const reels = async () => (await env.DB.prepare("SELECT media_id, analysis_status, caption FROM reels").all()).results;

/** What Instagram answers for the post p-1. */
function instagram(answer: Record<string, unknown> | (() => Response)) {
  return stubFetch((url) => {
    if (!url.includes("/p-1?fields=")) throw new Error(`unexpected fetch ${url}`);
    if (typeof answer === "function") return answer();
    return Response.json({ id: "p-1", media_product_type: "REELS", caption: "Naya Reel", timestamp: new Date(Date.now() - HOUR).toISOString(), ...answer });
  });
}

async function comment(ids: string[], attempts = 1) {
  const body = (id: string): CommentMessage => ({ comment_id: id, media_id: "p-1", user_id: `u-${id}`, username: "fan", text: "wow", ts: Date.now(), unknown_reel: true });
  const batch = createMessageBatch("comments-in", ids.map((id) => ({ id, timestamp: new Date(), attempts, body: body(id) })));
  await handleComments(batch as MessageBatch<CommentMessage>, e());
  return getQueueResult(batch, createExecutionContext());
}

beforeEach(async () => {
  await resetDb();
  await env.TOKENS.delete("not_a_reel:p-1");
  await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
  queued.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe("a comment on a Reel we don't know", () => {
  it("adds the Reel, queues its analysis once, and handles every comment in the batch", async () => {
    const spy = instagram({});
    await comment(["c-1", "c-2"]);
    expect(await reels()).toEqual([{ media_id: "p-1", analysis_status: "queued", caption: "Naya Reel" }]);
    expect(queued).toEqual(["p-1"]);
    expect(callsTo(spy, "/p-1?fields=")).toHaveLength(1);
    expect(await commentRow("c-1")).toMatchObject({ label: "other" });
    expect(await commentRow("c-2")).toMatchObject({ label: "other" });
  });

  it.each([
    ["a photo", { media_product_type: "FEED" }],
    ["an old Reel", { timestamp: new Date(Date.now() - 7 * 24 * HOUR).toISOString() }],
    ["a post that is gone", () => Response.json({ error: { message: "does not exist", code: 100 } }, { status: 400 })],
  ])("ignores %s, stores nothing and doesn't ask again", async (_, answer) => {
    const spy = instagram(answer);
    expect((await comment(["c-1"])).retryMessages).toEqual([]);
    await comment(["c-2"]);
    expect(await reels()).toEqual([]);
    expect(await commentRow("c-1")).toBeNull();
    expect(callsTo(spy, "/p-1?fields=")).toHaveLength(1);
  });

  it("tries again when Instagram is down, then leaves it to discovery instead of the dead letters", async () => {
    instagram(() => new Response("{}", { status: 503 }));
    expect((await comment(["c-1"])).retryMessages).toHaveLength(1);
    expect((await comment(["c-1"], 4)).retryMessages).toEqual([]);
    expect(await commentRow("c-1")).toBeNull();
  });

  it("asks nothing while paused, or when the Reel was added meanwhile", async () => {
    const spy = instagram({});
    await env.TOKENS.put("paused", "x");
    await comment(["c-1"]);
    expect(await reels()).toEqual([]);
    await env.TOKENS.delete("paused");
    await addReel("p-1");
    await comment(["c-2"]);
    expect(await commentRow("c-2")).not.toBeNull();
    expect(callsTo(spy, "/p-1?fields=")).toHaveLength(0);
  });
});
