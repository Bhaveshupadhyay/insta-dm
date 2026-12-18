import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import payload from "../fixtures/comment-webhook.json";
import type { CommentMessage, Env } from "../src/types";
import { extractComments, handleEvent, handleVerify, resetReelCache, verifySignature } from "../src/webhook";
import { addReel, resetDb, sign } from "./helpers";

function fakeQueue() {
  const sent: CommentMessage[] = [];
  const q = {
    send: async (b: CommentMessage) => void sent.push(b),
    sendBatch: async (msgs: Iterable<MessageSendRequest<CommentMessage>>) => {
      for (const m of msgs) sent.push(m.body);
    },
  } as unknown as Queue<CommentMessage>;
  return { q, sent };
}

function post(body: string, signature: string | null) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature) headers["x-hub-signature-256"] = signature;
  return new Request("https://worker.test/webhook", { method: "POST", body, headers });
}

describe("verifySignature", () => {
  const body = new TextEncoder().encode('{"a":1}');
  it("accepts a correct signature", async () => {
    expect(await verifySignature(env.IG_APP_SECRET, body, await sign('{"a":1}'))).toBe(true);
  });
  it("rejects a wrong secret, a tampered body, and a missing or malformed header", async () => {
    expect(await verifySignature(env.IG_APP_SECRET, body, await sign('{"a":1}', "other"))).toBe(false);
    expect(await verifySignature(env.IG_APP_SECRET, body, await sign('{"a":2}'))).toBe(false);
    expect(await verifySignature(env.IG_APP_SECRET, body, null)).toBe(false);
    expect(await verifySignature(env.IG_APP_SECRET, body, "md5=abc")).toBe(false);
  });
});

describe("GET /webhook", () => {
  it("echoes the challenge for the right verify token", async () => {
    const url = new URL(
      "https://worker.test/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=12345",
    );
    const res = handleVerify(url, env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("12345");
  });
  it("returns 403 for a wrong token", () => {
    const url = new URL("https://worker.test/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1");
    expect(handleVerify(url, env).status).toBe(403);
  });
});

describe("extractComments", () => {
  it("reads comment changes and converts entry.time to ms", () => {
    const out = extractComments(payload, 0);
    expect(out.map((c) => c.comment_id)).toEqual(["c-1001", "c-1002", "c-1003", "c-1004"]);
    expect(out[0]).toEqual({
      comment_id: "c-1001",
      media_id: "reel-1",
      user_id: "1111",
      username: "fan_one",
      text: "link plz",
      parent_id: null,
      ts: 1797050000 * 1000,
    });
  });
  it("keeps parent_id on a reply in a thread", () => {
    const out = extractComments(
      { entry: [{ time: 1, changes: [{ field: "comments", value: { id: "r1", text: "thanks!", parent_id: "c-1001", from: { id: "1111" }, media: { id: "reel-1" } } }] }] },
      0,
    );
    expect(out[0]).toMatchObject({ comment_id: "r1", parent_id: "c-1001" });
  });
  it("ignores other fields and incomplete values", () => {
    const out = extractComments(
      { entry: [{ changes: [{ field: "mentions", value: { id: "x" } }, { field: "comments", value: { id: "y" } }] }] },
      0,
    );
    expect(out).toEqual([]);
  });
});

describe("POST /webhook", () => {
  beforeEach(async () => {
    await resetDb();
    resetReelCache();
    await addReel("reel-1");
  });

  it("returns 401 and queues nothing on a bad signature", async () => {
    const { q, sent } = fakeQueue();
    const body = JSON.stringify(payload);
    const res = await handleEvent(post(body, "sha256=deadbeef"), { ...env, COMMENTS_Q: q } as Env);
    expect(res.status).toBe(401);
    expect(sent).toEqual([]);
  });

  it("queues other people's comments, not our own", async () => {
    const { q, sent } = fakeQueue();
    const body = JSON.stringify(payload);
    const res = await handleEvent(post(body, await sign(body)), { ...env, COMMENTS_Q: q } as Env);
    expect(res.status).toBe(200);
    // c-1003 is our own reply; c-1004 is on a post we don't know, for the consumer to look up
    expect(sent.map((m) => [m.comment_id, m.unknown_reel])).toEqual([["c-1001", undefined], ["c-1002", undefined], ["c-1004", true]]);
  });

  it("marks a comment on an unknown Reel of ours, and drops one on a Reel that is off or another account's", async () => {
    await addReel("r-off", 0);
    resetReelCache();
    const { q, sent } = fakeQueue();
    const entry = (id: string, ...media: string[]) => ({
      id,
      time: 1,
      changes: media.map((m) => ({ field: "comments", value: { id: `c-${m}`, text: "hi", from: { id: "1111" }, media: { id: m } } })),
    });
    const body = JSON.stringify({ object: "instagram", entry: [entry(env.IG_USER_ID, "reel-1", "r-off", "r-new"), entry("999", "r-theirs")] });
    await handleEvent(post(body, await sign(body)), { ...env, COMMENTS_Q: q } as Env);
    expect(sent.map((m) => [m.media_id, m.unknown_reel])).toEqual([["reel-1", undefined], ["r-new", true]]);
  });

  it("returns 200 on signed but unparseable JSON", async () => {
    const { q, sent } = fakeQueue();
    const res = await handleEvent(post("not json", await sign("not json")), { ...env, COMMENTS_Q: q } as Env);
    expect(res.status).toBe(200);
    expect(sent).toEqual([]);
  });
});

describe("shadow forwarding (SHADOW_WEBHOOK_URL)", () => {
  it("sends the same signed body to the shadow URL, and nothing when it isn't set", async () => {
    const { createExecutionContext, waitOnExecutionContext } = await import("cloudflare:test");
    const { vi } = await import("vitest");
    const worker = (await import("../src/index")).default;
    await resetDb();
    const body = JSON.stringify({ object: "instagram", entry: [] });
    const sig = await sign(body);
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const req = () => new Request("https://worker.test/webhook", { method: "POST", body, headers: { "x-hub-signature-256": sig } });
    try {
      const ctx = createExecutionContext();
      const res = await worker.fetch(req() as Request<unknown, IncomingRequestCfProperties>, { ...env, SHADOW_WEBHOOK_URL: "https://vps.test/webhook" } as Env, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      const [url, init] = spy.mock.calls[0];
      expect(url).toBe("https://vps.test/webhook");
      expect(new TextDecoder().decode(init!.body as ArrayBuffer)).toBe(body);
      expect((init!.headers as Record<string, string>)["x-hub-signature-256"]).toBe(sig);

      spy.mockClear();
      const ctx2 = createExecutionContext();
      await worker.fetch(req() as Request<unknown, IncomingRequestCfProperties>, env as Env, ctx2);
      await waitOnExecutionContext(ctx2);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
