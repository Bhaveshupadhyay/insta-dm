import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweep } from "../src/cron";
import { discoverReels, titleFrom, VIDEO_RETRY_MS } from "../src/discover";
import { captionScript, downloadVideo, MAX_VIDEO_BYTES, transcribeVideo } from "../src/transcribe";
import type { CommentMessage, Env, ReelRow } from "../src/types";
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
  timestamp: iso(HOUR),
  ...over,
});

/**
 * Fake Instagram + CDN + Gemini Files API. `media` is the /media listing;
 * `script` is what Gemini writes (null = generateContent fails with 503).
 */
function fakeWorld(media: unknown[], script: string | null = "Voiceover: बाघ की कहानी\nLesson: har pyaar pyaar nahi", comments: Record<string, unknown[]> = {}) {
  const deleted: string[] = [];
  let polls = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    if (url.includes("/media?fields=")) return Response.json({ data: media });
    const c = url.match(/graph\.instagram\.com\/[^/]+\/([^/]+)\/comments/);
    if (c) return Response.json({ data: comments[c[1]] ?? [] });
    if (url.startsWith("https://cdn.example/")) return new Response(new Uint8Array(1000), { headers: { "content-type": "video/mp4", "content-length": "1000" } });
    if (url.endsWith("/upload/v1beta/files")) return new Response("{}", { headers: { "x-goog-upload-url": "https://upload.example/session-1" } });
    if (url === "https://upload.example/session-1") return Response.json({ file: { name: "files/abc", uri: "https://gem/files/abc", state: "PROCESSING" } });
    if (url.endsWith("/v1beta/files/abc") && method === "DELETE") return void deleted.push("files/abc"), new Response("{}");
    if (url.endsWith("/v1beta/files/abc")) return Response.json({ state: ++polls >= 2 ? "ACTIVE" : "PROCESSING" });
    if (url.includes(":generateContent")) {
      return script === null ? new Response("overloaded", { status: 503 }) : Response.json({ candidates: [{ content: { parts: [{ text: script }] } }] });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  return { spy, deleted };
}

const gem = (over: Partial<Env> = {}) => ({ ...env, GEMINI_API_KEY: "gem-key", GEMINI_VIDEO_MODEL: "gemini-flash-latest", ...over }) as Env;
const reelRow = (id: string) => env.DB.prepare("SELECT * FROM reels WHERE media_id = ?").bind(id).first<ReelRow>();
const noSleep = async () => undefined;

beforeEach(async () => {
  await resetDb();
  vi.useFakeTimers({ toFake: ["setTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("discoverReels", () => {
  it("adds a new Reel with replies on and no DM, then writes its script from the video", async () => {
    const { deleted } = fakeWorld([reel("r-new")]);
    const p = discoverReels(gem(), "tok", Date.now());
    await vi.runAllTimersAsync();
    const out = await p;
    expect(out).toMatchObject({ added: ["r-new"], transcribed: ["r-new"], failed: [] });
    const row = (await reelRow("r-new"))!;
    expect(row).toMatchObject({ title: "Caption of r-new", keywords: "[]", dm_template: "", enabled: 1, public_reply_rate: 1, script_source: "video" });
    expect(row.script).toContain("Voiceover: बाघ की कहानी");
    expect(row.script).toContain("Caption: Caption of r-new");
    expect(deleted).toEqual(["files/abc"]);
  });

  it("skips posts that aren't Reels, Reels older than 6.5 days and Reels it knows", async () => {
    await env.DB.prepare(
      "INSERT INTO reels (media_id, keywords, dm_template, script, script_source, created_at) VALUES ('r-known', '[]', 'x', 'mine', 'manual', ?)",
    )
      .bind(Date.now())
      .run();
    fakeWorld([reel("r-known"), reel("r-old", { timestamp: iso(7 * DAY) }), reel("p-photo", { media_product_type: "FEED", media_type: "IMAGE" })]);
    const out = await discoverReels(gem(), "tok", Date.now());
    expect(out).toEqual({ added: [], transcribed: [], failed: [] });
    expect(await reelRow("r-old")).toBeNull();
    expect((await reelRow("r-known"))!.script).toBe("mine");
  });

  it("keeps the caption script when the video fails, and tries again for a day", async () => {
    fakeWorld([reel("r-1")], null);
    const now = Date.now();
    let p = discoverReels(gem(), "tok", now);
    await vi.runAllTimersAsync();
    expect((await p).failed).toEqual([{ media_id: "r-1", error: expect.stringContaining("generate_503") }]);
    expect(await reelRow("r-1")).toMatchObject({ script: "Caption: Caption of r-1\n\nUs dost ko tag karo", script_source: "caption" });

    vi.restoreAllMocks();
    fakeWorld([reel("r-1")]);
    p = discoverReels(gem(), "tok", now + HOUR);
    await vi.runAllTimersAsync();
    expect((await p).transcribed).toEqual(["r-1"]);

    // a day later it gives up
    await env.DB.prepare("UPDATE reels SET script_source = 'caption' WHERE media_id = 'r-1'").run();
    expect((await discoverReels(gem(), "tok", now + VIDEO_RETRY_MS + HOUR)).transcribed).toEqual([]);
  });

  it("says so when Instagram gives no media_url (copyrighted audio)", async () => {
    fakeWorld([reel("r-1", { media_url: undefined })]);
    expect((await discoverReels(gem(), "tok", Date.now())).failed).toEqual([{ media_id: "r-1", error: "no_media_url" }]);
    expect((await reelRow("r-1"))!.script_source).toBe("caption");
  });

  it("only adds Reels without a Gemini key", async () => {
    const { spy } = fakeWorld([reel("r-1")]);
    expect(await discoverReels(env, "tok", Date.now())).toEqual({ added: ["r-1"], transcribed: [], failed: [] });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("never overwrites a script you set meanwhile", async () => {
    fakeWorld([reel("r-1")]);
    await env.DB.prepare(
      "INSERT INTO reels (media_id, keywords, dm_template, script, script_source, created_at) VALUES ('r-1', '[]', '', 'Caption: x', 'caption', ?)",
    )
      .bind(Date.now())
      .run();
    // you post your own script while Gemini is still watching
    const p = discoverReels(gem(), "tok", Date.now());
    await env.DB.prepare("UPDATE reels SET script = 'mine', script_source = 'manual' WHERE media_id = 'r-1'").run();
    await vi.runAllTimersAsync();
    const out = await p;
    expect(await reelRow("r-1")).toMatchObject({ script: "mine", script_source: "manual" });
    expect(out.transcribed).toEqual([]); // nothing was replaced, so don't report it
  });

  it("Reels with no video don't use up the run's transcription attempts", async () => {
    fakeWorld([reel("r-a", { media_url: undefined }), reel("r-b", { media_url: undefined }), reel("r-c")]);
    const p = discoverReels(gem(), "tok", Date.now());
    await vi.runAllTimersAsync();
    const out = await p;
    expect(out.transcribed).toEqual(["r-c"]);
    expect(out.failed.map((f) => f.media_id).sort()).toEqual(["r-a", "r-b"]);
  });
});

describe("sweep with discovery", () => {
  it("picks up the comments a new Reel got before it was known, in the same run", async () => {
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    fakeWorld([reel("r-new")], "x", {
      "r-new": [{ id: "c-early", text: "Part 2 kab aayega?", from: { id: "u1", username: "fan" }, timestamp: iso(30 * 60_000) }],
    });
    const queued: CommentMessage[] = [];
    const q = { sendBatch: async (msgs: Iterable<{ body: CommentMessage }>) => void [...msgs].forEach((m) => queued.push(m.body)) };
    const p = sweep({ ...env, COMMENTS_Q: q } as unknown as Env, Date.now());
    await vi.runAllTimersAsync();
    expect((await p).queued).toBe(1);
    expect(queued[0]).toMatchObject({ comment_id: "c-early", media_id: "r-new" });
  });
});

describe("transcribe", () => {
  it("titles a Reel with the first caption line", () => {
    expect(titleFrom("\n  Har pyaar, pyaar nahi hota 💔\n\nUs dost ko tag karo")).toBe("Har pyaar, pyaar nahi hota 💔");
    expect(titleFrom(undefined)).toBeNull();
  });

  it("uses the caption as the script until the video is read", () => {
    expect(captionScript("  Har pyaar 💔 ")).toBe("Caption: Har pyaar 💔");
    expect(captionScript("")).toBeNull();
  });

  it("refuses a video too big for a Worker's memory", async () => {
    const big = vi.fn(async () => new Response("x", { headers: { "content-length": String(MAX_VIDEO_BYTES + 1) } })) as unknown as typeof fetch;
    expect(await downloadVideo("https://cdn.example/v.mp4", big)).toEqual({ ok: false, error: `too_large:${MAX_VIDEO_BYTES + 1}` });
  });

  it("uploads, waits for processing, asks with the caption, and deletes the file", async () => {
    const { spy, deleted } = fakeWorld([], "**Voiceover:** ek kahani");
    const r = await transcribeVideo("k", "gemini-flash-latest", { bytes: new ArrayBuffer(10), mime: "video/mp4" }, "Har pyaar 💔", fetch, noSleep);
    expect(r).toEqual({ ok: true, script: "Voiceover: ek kahani\n\nCaption: Har pyaar 💔" });
    const gen = spy.mock.calls.find(([u]) => String(u).includes(":generateContent"))!;
    expect(String(gen[0])).toContain("/models/gemini-flash-latest:generateContent");
    const body = JSON.parse((gen[1] as RequestInit).body as string);
    expect(body.contents[0].parts[0]).toEqual({ file_data: { mime_type: "video/mp4", file_uri: "https://gem/files/abc" } });
    expect(body.contents[0].parts[1].text).toContain("Har pyaar 💔");
    expect(deleted).toEqual(["files/abc"]);
  });

  it("an empty transcript is a failure, even with a caption to add", async () => {
    const { deleted } = fakeWorld([], "");
    const r = await transcribeVideo("k", "m", { bytes: new ArrayBuffer(10), mime: "video/mp4" }, "Har pyaar 💔", fetch, noSleep);
    expect(r).toEqual({ ok: false, error: "empty_output" });
    expect(deleted).toEqual(["files/abc"]);
  });

  it("a video stream that breaks after the headers is a download error, not a throw", async () => {
    const body = new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(5)), c.error(new Error("reset"))) });
    const f = vi.fn(async () => new Response(body, { headers: { "content-type": "video/mp4" } })) as unknown as typeof fetch;
    const r = await downloadVideo("https://cdn.example/x.mp4", f);
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/^download_body/);
  });

  it("deletes the uploaded file even when generation fails", async () => {
    const { deleted } = fakeWorld([], null);
    const r = await transcribeVideo("k", "m", { bytes: new ArrayBuffer(10), mime: "video/mp4" }, null, fetch, noSleep);
    expect(r.ok).toBe(false);
    expect(deleted).toEqual(["files/abc"]);
  });
});
