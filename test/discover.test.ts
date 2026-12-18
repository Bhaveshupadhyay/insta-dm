import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CRON_RECONCILE, runCron, sweep } from "../src/cron";
import { discoverReels, titleFrom } from "../src/discover";
import type { AnalyzeMessage, CommentMessage, Env, ReelRow } from "../src/types";
import { resetDb } from "./helpers";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
const reel = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  caption: `Caption of ${id}\n\nUs dost ko tag karo`,
  media_product_type: "REELS",
  media_type: "VIDEO",
  media_url: `https://cdn.example/${id}.mp4`,
  permalink: `https://www.instagram.com/reel/${id}/`,
  thumbnail_url: `https://cdn.example/${id}.jpg`,
  timestamp: iso(HOUR),
  ...over,
});

/** Fake Instagram: `media` is the /media listing. */
function fakeInstagram(media: unknown[], comments: Record<string, unknown[]> = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("/media?fields=")) return Response.json({ data: media });
    const c = url.match(/graph\.instagram\.com\/[^/]+\/([^/]+)\/comments/);
    if (c) return Response.json({ data: comments[c[1]] ?? [] });
    throw new Error(`unexpected fetch ${url}`);
  });
}

function withKey() {
  const sent: string[] = [];
  const ANALYZE_Q = { send: async (m: AnalyzeMessage) => void sent.push(m.media_id) };
  return { e: { ...env, GEMINI_API_KEY: "gem-key", ANALYZE_Q } as unknown as Env, sent };
}
const reelRow = (id: string) => env.DB.prepare("SELECT * FROM reels WHERE media_id = ?").bind(id).first<ReelRow>();

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

describe("discoverReels", () => {
  it("adds a new Reel with replies on, no DM and its caption as script, and queues its analysis once", async () => {
    fakeInstagram([reel("r-new")]);
    const { e, sent } = withKey();
    expect(await discoverReels(e, "tok", Date.now())).toEqual({ added: ["r-new"], queued: ["r-new"] });
    expect(await reelRow("r-new")).toMatchObject({
      title: "Caption of r-new",
      keywords: "[]",
      dm_template: "",
      enabled: 1,
      public_reply_rate: 1,
      script: "Caption: Caption of r-new\n\nUs dost ko tag karo",
      script_source: "caption",
      permalink: "https://www.instagram.com/reel/r-new/",
      thumbnail_url: "https://cdn.example/r-new.jpg",
      posted_at: expect.any(Number),
      analysis_status: "queued",
    });
    expect(await discoverReels(e, "tok", Date.now())).toEqual({ added: [], queued: [] });
    expect(sent).toEqual(["r-new"]);
  });

  it("skips posts that aren't Reels and Reels older than 6.5 days", async () => {
    fakeInstagram([reel("r-old", { timestamp: iso(7 * DAY) }), reel("p-photo", { media_product_type: "FEED", media_type: "IMAGE" })]);
    expect(await discoverReels(withKey().e, "tok", Date.now())).toEqual({ added: [], queued: [] });
    expect(await reelRow("r-old")).toBeNull();
  });

  it("reads on until posts are too old, and keeps what it read when a later page fails", async () => {
    const photo = (id: string, ago: number) => reel(id, { media_product_type: "FEED", media_type: "IMAGE", timestamp: iso(ago) });
    const pages: Record<string, unknown> = {
      "": { data: [photo("p-1", HOUR)], paging: { next: "x", cursors: { after: "two" } } },
      two: { data: [reel("r-2"), photo("p-2", 8 * DAY)], paging: { next: "x", cursors: { after: "three" } } },
    };
    const after = (input: unknown) => new URL(String(input)).searchParams.get("after") ?? "";
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => Response.json(pages[after(input)]));
    expect((await discoverReels(withKey().e, "tok", Date.now())).added).toEqual(["r-2"]);
    expect(spy.mock.calls.map(([u]) => after(u))).toEqual(["", "two"]);

    pages[""] = { data: [reel("r-1")], paging: { next: "x", cursors: { after: "two" } } };
    spy.mockImplementation(async (input) => (after(input) ? Response.json({ error: { code: 190 } }, { status: 400 }) : Response.json(pages[""])));
    expect(await discoverReels(withKey().e, "tok", Date.now())).toMatchObject({ added: ["r-1"], failed: { outcome: expect.not.stringMatching("^ok$") } });
  });

  it("finds a Reel behind more than 100 recent posts, and looks up more than 100 at once", async () => {
    const many = Array.from({ length: 130 }, (_, i) => reel(`m-${i}`));
    const list = many.map((m) => env.DB.prepare("INSERT INTO reels (media_id, keywords, dm_template, created_at, analysis_status) VALUES (?, '[]', '', 1, 'ready')").bind(m.id));
    await env.DB.batch(list);
    const all = [...many, reel("r-last")];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const from = Number(new URL(String(input)).searchParams.get("after") ?? 0);
      const to = from + 25;
      return Response.json({ data: all.slice(from, to), ...(to < all.length && { paging: { next: "x", cursors: { after: String(to) } } }) });
    });
    expect(await discoverReels(withKey().e, "tok", Date.now())).toEqual({ added: ["r-last"], queued: ["r-last"] });
  });

  it("reads to the start of the window however small the pages are, past an empty one", async () => {
    const photos = Array.from({ length: 30 }, (_, i) => [reel(`p-${i}`, { media_product_type: "FEED", media_type: "IMAGE" })]);
    const pages = [...photos, [], [reel("r-last")], [reel("r-old", { timestamp: iso(8 * DAY) })], [reel("r-older", { timestamp: iso(9 * DAY) })]];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const page = Number(new URL(String(input)).searchParams.get("after") ?? 0);
      return Response.json({ data: pages[page], paging: { next: "x", cursors: { after: String(page + 1) } } });
    });
    expect((await discoverReels(withKey().e, "tok", Date.now())).added).toEqual(["r-last"]);
    expect(spy).toHaveBeenCalledTimes(33);
  });

  it("stops when Instagram gives a cursor it gave before", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ data: [reel("r-1")], paging: { next: "x", cursors: { after: "same" } } }),
    );
    await discoverReels(withKey().e, "tok", Date.now());
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("queues a known Reel that was never analysed, keeping your script", async () => {
    await env.DB.prepare(
      "INSERT INTO reels (media_id, keywords, dm_template, script, script_source, created_at) VALUES ('r-known', '[]', 'x', 'mine', 'manual', ?)",
    )
      .bind(Date.now())
      .run();
    fakeInstagram([reel("r-known")]);
    expect(await discoverReels(withKey().e, "tok", Date.now())).toEqual({ added: [], queued: ["r-known"] });
    expect(await reelRow("r-known")).toMatchObject({ script: "mine", script_source: "manual", analysis_status: "queued" });
  });

  it("two runs at once add and queue a Reel once", async () => {
    fakeInstagram([reel("r-1")]);
    const { e, sent } = withKey();
    const runs = await Promise.all([discoverReels(e, "tok", Date.now()), discoverReels(e, "tok", Date.now())]);
    expect(runs.flatMap((r) => r.added)).toEqual(["r-1"]);
    expect(sent).toEqual(["r-1"]);
  });

  it("without a Gemini key only adds Reels, and queues them once there is one", async () => {
    fakeInstagram([reel("r-1")]);
    expect(await discoverReels(env, "tok", Date.now())).toEqual({ added: ["r-1"], queued: [] });
    expect((await reelRow("r-1"))!.analysis_status).toBeNull();
    expect((await discoverReels(withKey().e, "tok", Date.now())).queued).toEqual(["r-1"]);
  });

  it("runs every 15 minutes, but not while paused", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    await env.TOKENS.put("paused", "x");
    const spy = fakeInstagram([reel("r-1")]);
    await runCron(CRON_RECONCILE, withKey().e);
    expect(spy).not.toHaveBeenCalled();
    await env.TOKENS.delete("paused");
    await runCron(CRON_RECONCILE, withKey().e);
    expect((await reelRow("r-1"))!.analysis_status).toBe("queued");
  });

  it("still finds new Reels when the analysis queue is down", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    await env.DB.prepare(
      "INSERT INTO reels (media_id, keywords, dm_template, created_at, analysis_status, analysis_next_at) VALUES ('r-late', '[]', '', 1, 'queued', 1)",
    ).run();
    fakeInstagram([reel("r-1"), reel("r-2")]);
    const no = async () => Promise.reject(new Error("queue down"));
    await runCron(CRON_RECONCILE, { ...withKey().e, ANALYZE_Q: { send: no, sendBatch: no } } as unknown as Env);
    expect(await reelRow("r-1")).not.toBeNull();
    expect(await reelRow("r-2")).not.toBeNull();
  });

  it("still finds new Reels when the comment queue is down, and reports the failure", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    await env.DB.prepare(
      `INSERT INTO comments (comment_id, media_id, user_id, text, commented_at, dm_status, updated_at)
       VALUES ('c-late', 'r-old', 'u', 'link', ?, 'pending', 1)`,
    )
      .bind(Date.now() - 60_000)
      .run();
    fakeInstagram([reel("r-1")]);
    const COMMENTS_Q = { sendBatch: async () => Promise.reject(new Error("comment queue down")) };
    await expect(runCron(CRON_RECONCILE, { ...withKey().e, COMMENTS_Q } as unknown as Env)).rejects.toThrow("comment queue down");
    expect(await reelRow("r-1")).not.toBeNull();
  });

  it("holds overdue analyses while paused", async () => {
    await env.TOKENS.put("paused", "x");
    await env.DB.prepare(
      "INSERT INTO reels (media_id, keywords, dm_template, created_at, analysis_status, analysis_next_at) VALUES ('r-late', '[]', '', 1, 'queued', 1)",
    ).run();
    const sendBatch = vi.fn(async () => undefined);
    const e = { ...withKey().e, ANALYZE_Q: { sendBatch } } as unknown as Env;
    await runCron(CRON_RECONCILE, e);
    expect(sendBatch).not.toHaveBeenCalled();
    await env.TOKENS.delete("paused");
    await runCron(CRON_RECONCILE, e);
    expect(sendBatch).toHaveBeenCalledTimes(1);
  });

  it("titles a Reel with the first caption line", () => {
    expect(titleFrom("\n  Har pyaar, pyaar nahi hota 💔\n\nUs dost ko tag karo")).toBe("Har pyaar, pyaar nahi hota 💔");
    expect(titleFrom(undefined)).toBeNull();
  });
});

describe("sweep with discovery", () => {
  it("picks up the comments a new Reel got before it was known, in the same run", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    fakeInstagram([reel("r-new")], {
      "r-new": [{ id: "c-early", text: "Part 2 kab aayega?", from: { id: "u1", username: "fan" }, timestamp: iso(30 * 60_000) }],
    });
    const queued: CommentMessage[] = [];
    const q = { sendBatch: async (msgs: Iterable<{ body: CommentMessage }>) => void [...msgs].forEach((m) => queued.push(m.body)) };
    expect((await sweep({ ...env, COMMENTS_Q: q } as unknown as Env, Date.now())).queued).toBe(1);
    expect(queued[0]).toMatchObject({ comment_id: "c-early", media_id: "r-new" });
  });
});
