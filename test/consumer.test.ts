import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import type { CommentMessage } from "../src/types";
import { addReel, commentRow, resetDb } from "./helpers";

function msg(id: string, body: Partial<CommentMessage> = {}) {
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

async function run(messages: ReturnType<typeof msg>[]) {
  const batch = createMessageBatch<CommentMessage>("comments-in", messages);
  const ctx = createExecutionContext();
  await worker.queue(batch, env, ctx);
  return getQueueResult(batch, ctx);
}

describe("comments-in consumer", () => {
  beforeEach(async () => {
    await resetDb();
    await addReel("reel-1");
  });

  it("claims a new comment and leaves it pending for the DM path", async () => {
    const result = await run([msg("m1")]);
    expect(result.explicitAcks).toEqual(["m1"]);
    const row = await commentRow("c-1");
    expect(row).toMatchObject({ media_id: "reel-1", user_id: "1111", text: "link plz", dm_status: "pending", attempts: 1 });
  });

  it("drops a duplicate delivered in the same batch", async () => {
    const result = await run([msg("m1"), msg("m2")]);
    expect(result.explicitAcks).toEqual(["m1", "m2"]);
    const { results } = await env.DB.prepare("SELECT * FROM comments").all();
    expect(results).toHaveLength(1);
  });

  it("drops a duplicate delivered in a later batch without touching the row", async () => {
    await run([msg("m1")]);
    const before = await commentRow("c-1");
    await env.DB.prepare("UPDATE comments SET dm_status = 'sent' WHERE comment_id = 'c-1'").run();
    const result = await run([msg("m2", { text: "changed" })]);
    expect(result.explicitAcks).toEqual(["m2"]);
    const after = await commentRow("c-1");
    expect(after).toMatchObject({ text: before!.text, dm_status: "sent", attempts: 1 });
  });

  it("marks comments older than 6.5 days expired", async () => {
    await run([msg("m1", { ts: Date.now() - 6.6 * 24 * 3600 * 1000 })]);
    expect((await commentRow("c-1"))!.dm_status).toBe("expired");
  });

  it("skips comments on a disabled Reel", async () => {
    await addReel("reel-1", 0);
    await run([msg("m1")]);
    expect(await commentRow("c-1")).toMatchObject({ dm_status: "skipped", last_error: "reel_disabled" });
  });

  it("keeps processing the batch when one message fails", async () => {
    // A null user_id violates NOT NULL, so the claim throws for m1 only.
    const result = await run([msg("m1", { comment_id: "bad", user_id: null as unknown as string }), msg("m2", { comment_id: "c-2" })]);
    expect(result.retryMessages.map((r) => r.msgId)).toEqual(["m1"]);
    expect(result.explicitAcks).toEqual(["m2"]);
    expect((await commentRow("c-2"))!.dm_status).toBe("pending");
  });
});
