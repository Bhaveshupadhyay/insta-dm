import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweep } from "../src/cron";
import { discoverReels, titleFrom, VIDEO_RETRY_MS } from "../src/discover";
import { fetchFromDownloader, isSetupError } from "../src/downloader";
import { supadataScript } from "../src/supadata";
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

/**
 * Run the fake timers until `p` settles. One flush is enough when the database
 * answers in-process (D1 in workerd); Postgres answers over the network, between
 * flushes, so keep flushing. setInterval isn't faked, so it gives real I/O a turn.
 */
async function settle(p: Promise<unknown>, budgetMs = 15_000) {
  let done = false;
  p.then(() => (done = true), () => (done = true));
  const deadline = performance.now() + budgetMs; // performance isn't faked
  while (!done) {
    if (performance.now() > deadline) throw new Error(`settle: still pending after ${budgetMs} ms`);
    await vi.runAllTimersAsync();
    if (!done) await new Promise<void>((r) => { const id = setInterval(() => (clearInterval(id), r()), 1); });
  }
}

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
    await settle(p);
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
    await settle(p);
    expect((await p).failed).toEqual([{ media_id: "r-1", error: expect.stringContaining("generate_503") }]);
    expect(await reelRow("r-1")).toMatchObject({ script: "Caption: Caption of r-1\n\nUs dost ko tag karo", script_source: "caption" });

    vi.restoreAllMocks();
    fakeWorld([reel("r-1")]);
    p = discoverReels(gem(), "tok", now + HOUR);
    await settle(p);
    expect((await p).transcribed).toEqual(["r-1"]);

    // a day later it gives up
    await env.DB.prepare("UPDATE reels SET script_source = 'caption' WHERE media_id = 'r-1'").run();
    expect((await discoverReels(gem(), "tok", now + VIDEO_RETRY_MS + HOUR)).transcribed).toEqual([]);
  });

  it("without media_url (copyrighted audio) and no Supadata key, keeps the caption and alerts once", async () => {
    fakeWorld([reel("r-1", { media_url: undefined })]);
    const notify = vi.spyOn(console, "log");
    expect((await discoverReels(gem(), "tok", Date.now())).failed).toEqual([{ media_id: "r-1", error: "no_media_url" }]);
    expect((await reelRow("r-1"))!.script_source).toBe("caption_only");
    expect(notify.mock.calls.filter((c) => String(c[0]).includes("discover.script_unavailable"))).toHaveLength(1);
    // not tried again
    expect(await discoverReels(gem(), "tok", Date.now() + HOUR)).toEqual({ added: [], transcribed: [], failed: [] });
  });

  it("without media_url, transcribes the Reel from its URL with Supadata", async () => {
    const { spy } = fakeWorld([reel("r-1", { media_url: undefined })]);
    const base = spy.getMockImplementation()!;
    let asked = "";
    spy.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.supadata.ai/v1/transcript?")) {
        asked = url;
        expect(new Headers(init?.headers).get("x-api-key")).toBe("sd-key");
        return Response.json({ content: "40 dost bulaye, aaya ek bhi nahi", lang: "hi" });
      }
      return base(input, init);
    });
    const out = await discoverReels(gem({ SUPADATA_API_KEY: "sd-key" }), "tok", Date.now());
    expect(out.transcribed).toEqual(["r-1"]);
    expect(new URL(asked).searchParams.get("url")).toBe("https://www.instagram.com/reel/r-1/");
    expect(await reelRow("r-1")).toMatchObject({
      script: "Voiceover: 40 dost bulaye, aaya ek bhi nahi\n\nCaption: Caption of r-1\n\nUs dost ko tag karo",
      script_source: "transcript",
    });
  });

  it("works with only a Supadata key, and leaves Reels with a video to Gemini", async () => {
    const { spy } = fakeWorld([reel("r-vid"), reel("r-music", { media_url: undefined })]);
    const base = spy.getMockImplementation()!;
    spy.mockImplementation(async (input, init) =>
      String(input).startsWith("https://api.supadata.ai/") ? Response.json({ content: "hello" }) : base(input, init),
    );
    const out = await discoverReels({ ...env, SUPADATA_API_KEY: "sd-key" } as Env, "tok", Date.now());
    expect(out.transcribed).toEqual(["r-music"]);
    expect((await reelRow("r-vid"))!.script_source).toBe("caption");
  });

  it("tries Supadata again next run after a temporary failure, but not after a final one", async () => {
    const { spy } = fakeWorld([reel("r-busy", { media_url: undefined }), reel("r-mute", { media_url: undefined })]);
    const base = spy.getMockImplementation()!;
    spy.mockImplementation(async (input, init) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("api.supadata.ai") && url.includes("r-busy")) return new Response("{}", { status: 429 });
      if (url.includes("api.supadata.ai") && url.includes("r-mute")) return Response.json({ error: "transcript-unavailable" }, { status: 206 });
      return base(input, init);
    });
    const p = discoverReels(gem({ SUPADATA_API_KEY: "sd-key" }), "tok", Date.now());
    await settle(p); // the 429 waits
    const out = await p;
    expect(out.failed.map((f) => f.media_id)).toEqual(["r-busy", "r-mute"]);
    expect((await reelRow("r-busy"))!.script_source).toBe("caption");
    expect((await reelRow("r-mute"))!.script_source).toBe("caption_only");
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
    await settle(p);
    const out = await p;
    expect(await reelRow("r-1")).toMatchObject({ script: "mine", script_source: "manual" });
    expect(out.transcribed).toEqual([]); // nothing was replaced, so don't report it
  });

  it("Reels with no video don't use up the run's transcription attempts", async () => {
    fakeWorld([reel("r-a", { media_url: undefined }), reel("r-b", { media_url: undefined }), reel("r-c")]);
    const p = discoverReels(gem(), "tok", Date.now());
    await settle(p);
    const out = await p;
    expect(out.transcribed).toEqual(["r-c"]);
    expect(out.failed.map((f) => f.media_id).sort()).toEqual(["r-a", "r-b"]);
  });
});

const DL = "https://dl.example";
const dlEnv = (over: Partial<Env> = {}) => gem({ DOWNLOADER_URL: `${DL}/`, DOWNLOADER_TOKEN: "dl-token", ...over });

/** fakeWorld plus the downloader (`answer` per Reel URL) and Supadata. */
function withDownloader(media: unknown[], answer: (reelUrl: string) => Response) {
  const world = fakeWorld(media);
  const base = world.spy.getMockImplementation()!;
  const asked: Array<{ url: string; headers: Headers }> = [];
  const supadata: string[] = [];
  world.spy.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === `${DL}/v1/fetch`) {
      const reelUrl = JSON.parse(String(init?.body)).url as string;
      asked.push({ url: reelUrl, headers: new Headers(init?.headers) });
      return answer(reelUrl);
    }
    if (url.startsWith("https://api.supadata.ai/")) return supadata.push(url), Response.json({ content: "sirf awaaz" });
    return base(input, init);
  });
  return { ...world, asked, supadata };
}
const mp4 = () => new Response(new Uint8Array(500), { headers: { "content-type": "video/mp4", "content-length": "500" } });
const dlError = (status: number, error: string, retryable: boolean) => Response.json({ error, retryable, detail: "" }, { status });

describe("discoverReels with the downloader", () => {
  it("downloads a Reel without media_url and lets Gemini watch it", async () => {
    const { asked, supadata, deleted } = withDownloader([reel("r-1", { media_url: undefined })], mp4);
    const p = discoverReels(dlEnv({ SUPADATA_API_KEY: "sd-key", DOWNLOADER_ACCESS_ID: "id", DOWNLOADER_ACCESS_SECRET: "sec" }), "tok", Date.now());
    await settle(p);
    expect((await p).transcribed).toEqual(["r-1"]);
    expect(asked).toHaveLength(1);
    expect(asked[0].url).toBe("https://www.instagram.com/reel/r-1/");
    expect(asked[0].headers.get("authorization")).toBe("Bearer dl-token");
    expect(asked[0].headers.get("cf-access-client-id")).toBe("id");
    expect(asked[0].headers.get("cf-access-client-secret")).toBe("sec");
    expect(supadata).toEqual([]);
    expect(deleted).toEqual(["files/abc"]);
    expect((await reelRow("r-1"))!).toMatchObject({ script_source: "video" });
  });

  it("falls back to Supadata at once when the downloader says the Reel is gone", async () => {
    const { supadata } = withDownloader([reel("r-1", { media_url: undefined })], () => dlError(404, "not_found", false));
    expect((await discoverReels(dlEnv({ SUPADATA_API_KEY: "sd-key" }), "tok", Date.now())).transcribed).toEqual(["r-1"]);
    expect(supadata).toHaveLength(1);
    expect((await reelRow("r-1"))!.script_source).toBe("transcript");
  });

  it("waits for a downloader that is down, then settles for Supadata after 12 hours", async () => {
    const now = Date.now();
    const { asked, supadata } = withDownloader([reel("r-1", { media_url: undefined })], () => new Response("<html>502</html>", { status: 502 }));
    const first = await discoverReels(dlEnv({ SUPADATA_API_KEY: "sd-key" }), "tok", now);
    expect(first.failed).toEqual([{ media_id: "r-1", error: "downloader_http_502" }]);
    expect(supadata).toEqual([]);
    expect((await reelRow("r-1"))!.script_source).toBe("caption");

    const later = await discoverReels(dlEnv({ SUPADATA_API_KEY: "sd-key" }), "tok", now + VIDEO_RETRY_MS / 2 + HOUR);
    expect(later.transcribed).toEqual(["r-1"]);
    expect(asked).toHaveLength(2);
    expect(supadata).toHaveLength(1);
  });

  it("without Supadata, keeps retrying a temporary failure and gives up on a final one", async () => {
    withDownloader([reel("r-busy", { media_url: undefined }), reel("r-big", { media_url: undefined })], (u) =>
      u.includes("r-busy") ? dlError(429, "rate_limited", true) : dlError(413, "too_large", false),
    );
    const out = await discoverReels(dlEnv(), "tok", Date.now());
    expect(out.failed).toEqual([
      { media_id: "r-busy", error: "downloader_rate_limited" },
      { media_id: "r-big", error: "downloader_too_large" },
    ]);
    expect((await reelRow("r-busy"))!.script_source).toBe("caption");
    expect((await reelRow("r-big"))!.script_source).toBe("caption_only");
  });

  it("gives up after a day of temporary failures, and tells you once", async () => {
    const now = Date.now();
    withDownloader([reel("r-1", { media_url: undefined })], () => dlError(503, "busy", true));
    await discoverReels(dlEnv(), "tok", now);
    expect((await reelRow("r-1"))!.script_source).toBe("caption");
    const logs = vi.spyOn(console, "log");
    const late = await discoverReels(dlEnv(), "tok", now + VIDEO_RETRY_MS + HOUR);
    expect(late.failed).toEqual([]);
    expect((await reelRow("r-1"))!.script_source).toBe("caption_only");
    await discoverReels(dlEnv(), "tok", now + VIDEO_RETRY_MS + 2 * HOUR);
    expect(logs.mock.calls.filter((c) => String(c[0]).includes("discover.script_unavailable"))).toHaveLength(1);
  });

  it("without any provider key, a Reel without media_url still ends as caption_only", async () => {
    fakeWorld([reel("r-1", { media_url: undefined })]);
    await discoverReels(env, "tok", Date.now());
    expect((await reelRow("r-1"))!.script_source).toBe("caption_only");
  });

  it("treats a wrong URL or token as a setup error: logs it, alerts, and waits instead of using Supadata", async () => {
    for (const [answer, code] of [
      [() => dlError(401, "unauthorized", false), "unauthorized"],
      [() => new Response("<html>not found</html>", { status: 404 }), "http_404"],
    ] as const) {
      await resetDb();
      vi.restoreAllMocks();
      const { supadata } = withDownloader([reel("r-1", { media_url: undefined })], answer);
      const warn = vi.spyOn(console, "warn");
      const error = vi.spyOn(console, "error");
      const out = await discoverReels(dlEnv({ SUPADATA_API_KEY: "sd-key" }), "tok", Date.now());
      expect(out.failed).toEqual([{ media_id: "r-1", error: `downloader_${code}` }]);
      expect(supadata).toEqual([]);
      expect((await reelRow("r-1"))!.script_source).toBe("caption");
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("discover.downloader_failed") && String(c[0]).includes('"setup":true'))).toHaveLength(1);
      expect(error.mock.calls.filter((c) => String(c[0]).includes("downloader.misconfigured"))).toHaveLength(1);
    }
  });

  it("logs a downloader failure even when Supadata takes over", async () => {
    withDownloader([reel("r-1", { media_url: undefined })], () => dlError(404, "not_found", false));
    const warn = vi.spyOn(console, "warn");
    expect((await discoverReels(dlEnv({ SUPADATA_API_KEY: "sd-key" }), "tok", Date.now())).transcribed).toEqual(["r-1"]);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("discover.downloader_failed") && String(c[0]).includes("not_found"))).toHaveLength(1);
  });

  it("alerts when the downloader needs a fresh login", async () => {
    withDownloader([reel("r-1", { media_url: undefined })], () => dlError(503, "login_required", true));
    const logs = vi.spyOn(console, "error");
    await discoverReels(dlEnv(), "tok", Date.now());
    expect(logs.mock.calls.filter((c) => String(c[0]).includes("downloader.login_required"))).toHaveLength(1);
  });

  it("isn't used without a Gemini key, or for Reels that have a media_url", async () => {
    const { asked } = withDownloader([reel("r-vid"), reel("r-music", { media_url: undefined })], mp4);
    const p = discoverReels(dlEnv(), "tok", Date.now());
    await settle(p);
    expect((await p).transcribed).toEqual(["r-vid", "r-music"]);
    expect(asked.map((a) => a.url)).toEqual(["https://www.instagram.com/reel/r-music/"]);
    await resetDb();
    await discoverReels(dlEnv({ GEMINI_API_KEY: undefined, SUPADATA_API_KEY: "sd-key" }), "tok", Date.now());
    expect(asked).toHaveLength(1);
  });
});

describe("fetchFromDownloader", () => {
  const e = { DOWNLOADER_URL: DL, DOWNLOADER_TOKEN: "t" } as Env;
  const call = (res: Response | Error) =>
    fetchFromDownloader(e, "https://www.instagram.com/reel/x/", async () => {
      if (res instanceof Error) throw res;
      return res;
    });

  it("knows a setup error from a Reel's own failure", () => {
    for (const e of ["unauthorized", "bad_request", "http_401", "http_403", "http_404", "http_405", "not_video:text/html"]) expect(isSetupError(e)).toBe(true);
    for (const e of ["not_found", "too_large", "login_required", "http_502", "http_429", "busy", "timeout"]) expect(isSetupError(e)).toBe(false);
  });

  it("returns the video", async () => {
    expect(await call(mp4())).toMatchObject({ ok: true, mime: "video/mp4" });
  });

  it("treats a JSON null error body like no body", async () => {
    expect(await call(new Response("null", { status: 502, headers: { "content-type": "application/json" } }))).toEqual({ ok: false, error: "http_502", retryable: true });
  });

  it("still classifies the answer when its body can't be cancelled", async () => {
    const broken = (type: string, length: string) => {
      const body = new ReadableStream({ start: (c) => c.error(new Error("body failed")) });
      return new Response(body, { headers: { "content-type": type, "content-length": length } });
    };
    expect(await call(broken("text/html", "5"))).toEqual({ ok: false, error: "not_video:text/html", retryable: true });
    expect(await call(broken("video/mp4", String(MAX_VIDEO_BYTES + 1)))).toMatchObject({ ok: false, retryable: false });
  });

  it("refuses an answer that isn't a video, like Cloudflare Access's login page", async () => {
    expect(await call(new Response("<html>", { headers: { "content-type": "text/html" } }))).toEqual({ ok: false, error: "not_video:text/html", retryable: true });
  });

  it("refuses a video too big for the Worker", async () => {
    const big = new Response("x", { headers: { "content-type": "video/mp4", "content-length": String(MAX_VIDEO_BYTES + 1) } });
    expect(await call(big)).toMatchObject({ ok: false, retryable: false });
  });

  it("reads the error code, and guesses from the status without one", async () => {
    expect(await call(dlError(404, "not_found", false))).toEqual({ ok: false, error: "not_found", retryable: false });
    expect(await call(new Response("bad gateway", { status: 502 }))).toEqual({ ok: false, error: "http_502", retryable: true });
    expect(await call(new Response("no", { status: 403 }))).toEqual({ ok: false, error: "http_403", retryable: false });
    expect(await call(new Error("boom"))).toMatchObject({ ok: false, retryable: true });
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
    await settle(p);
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

describe("supadataScript", () => {
  it("waits and asks again after a rate-limit 429", async () => {
    let calls = 0;
    const waits: number[] = [];
    const f = (async () =>
      ++calls < 3 ? Response.json({ error: "limit-exceeded" }, { status: 429 }) : Response.json({ content: "ek do" })) as typeof fetch;
    expect(await supadataScript("k", "u", null, f, async (ms) => void waits.push(ms))).toEqual({ ok: true, script: "Voiceover: ek do" });
    expect(waits).toEqual([5_000, 15_000]);
  });

  it("doesn't wait when out of credits", async () => {
    const f = (async () => Response.json({ error: "limit-exceeded", upgradeUrl: "https://supadata.ai/pricing" }, { status: 429 })) as typeof fetch;
    expect(await supadataScript("k", "u", null, f, noSleep)).toEqual({ ok: false, error: "supadata_out_of_credits", final: false });
  });

  it("waits for a 202 job and joins chunked content", async () => {
    const calls: string[] = [];
    let polls = 0;
    const f = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/transcript?")) return Response.json({ jobId: "job 1" }, { status: 202 });
      return Response.json(++polls < 2 ? { status: "active" } : { status: "completed", content: [{ text: "ek" }, { text: " do " }] });
    }) as typeof fetch;
    const res = await supadataScript("k", "https://www.instagram.com/reel/x/", null, f, noSleep);
    expect(res).toEqual({ ok: true, script: "Voiceover: ek do" });
    expect(calls.at(-1)).toBe("https://api.supadata.ai/v1/transcript/job%201");
  });

  it("treats a failed job, 404 and empty speech as final, and 5xx or network errors as temporary", async () => {
    const run = (r: () => Response | Promise<Response>) =>
      supadataScript("k", "u", null, (async (input: RequestInfo | URL) =>
        String(input).includes("/transcript?") ? r() : Response.json({ status: "failed", error: { message: "x" } })) as typeof fetch, noSleep);
    expect(await run(() => Response.json({ jobId: "j" }, { status: 202 }))).toMatchObject({ ok: false, final: true });
    expect(await run(() => new Response("{}", { status: 404 }))).toMatchObject({ ok: false, final: true });
    expect(await run(() => Response.json({ content: "  " }))).toMatchObject({ ok: false, error: "supadata_no_speech", final: true });
    expect(await run(() => new Response("{}", { status: 503 }))).toMatchObject({ ok: false, final: false });
    expect(await run(() => Promise.reject(new TypeError("network")))).toMatchObject({ ok: false, final: false });
  });

  it("never starts a second paid job: a poll that fails or times out after a job is accepted is final", async () => {
    const accepted = (poll: () => Response | Promise<Response>) =>
      supadataScript("k", "u", null, (async (input: RequestInfo | URL) =>
        String(input).includes("/transcript?") ? Response.json({ jobId: "j" }, { status: 202 }) : poll()) as typeof fetch, noSleep);
    expect(await accepted(() => new Response("{}", { status: 503 }))).toMatchObject({ ok: false, error: "supadata_poll_503", final: true });
    expect(await accepted(() => Promise.reject(new TypeError("network")))).toMatchObject({ ok: false, final: true });
    expect(await accepted(() => Response.json({ status: "active" }))).toMatchObject({ ok: false, error: "supadata_job_timeout", final: true });
  });
});
