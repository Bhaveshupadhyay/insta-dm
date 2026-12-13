import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import payload from "../fixtures/comment-webhook.json";
import { addReel, commentRow, resetDb, sign } from "./helpers";

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe("webhook → queue → consumer → D1", () => {
  it("stores each comment once, even when Meta delivers the webhook twice", async () => {
    await resetDb();
    await addReel("reel-1");
    const fresh = { ...payload, entry: payload.entry.map((e) => ({ ...e, time: Math.floor(Date.now() / 1000) })) };
    const body = JSON.stringify(fresh);
    const req = async () =>
      exports.default.fetch("https://worker.test/webhook", {
        method: "POST",
        body,
        headers: { "content-type": "application/json", "x-hub-signature-256": await sign(body) },
      });

    expect((await req()).status).toBe(200);
    expect((await req()).status).toBe(200);

    await waitFor(() => commentRow("c-1001"));
    await waitFor(() => commentRow("c-1002"));
    // let the second delivery drain too
    await new Promise((r) => setTimeout(r, 6_000));

    // The test Worker has no GEMINI_API_KEY, so nothing can be approved for a
    // DM: both comments wait in review (stored once each).
    const { results } = await env.DB.prepare("SELECT comment_id, dm_status FROM comments ORDER BY comment_id").all();
    expect(results).toEqual([
      { comment_id: "c-1001", dm_status: "review" },
      { comment_id: "c-1002", dm_status: "review" },
    ]);
  });
});
