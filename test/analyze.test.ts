import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAdmin } from "../src/admin";
import { ANALYSIS_SCHEMA, captionScript, parseAnalysis, scriptFromAnalysis, type ReelAnalysis } from "../src/analysis";
import { analyzeReel, MAX_ATTEMPTS, queueAnalysis, requeueStaleAnalyses, RETRY_DELAYS_MS, RUN_LOST_AFTER_MS } from "../src/analyze";
import { MAX_VIDEO_BYTES, openVideo, uploadVideo } from "../src/gemini-files";
import { MAX_SCRIPT_CHARS } from "../src/generate";
import type { AnalyzeMessage, CtaRow, Env, ReelRow } from "../src/types";
import { resetDb } from "./helpers";

const COURSE = {
  summary: "A free course on Notion.",
  voiceover: "Comment COURSE aur main DM kar dunga",
  on_screen_text: "FREE",
  story: "He shows his setup.",
  lesson: "Plan your day.",
  topics: ["notion", "notion", "productivity"],
  language: "Hinglish",
  cta: {
    found: true,
    type: "comment_for_dm",
    quote: "Comment COURSE aur main DM kar dunga",
    where: "voiceover",
    offer: "free Notion course",
    trigger_phrases: ["COURSE"],
    confidence: 0.93,
  },
};
const NO_CTA = { ...COURSE, cta: { found: false, type: "none", quote: "", where: "caption", offer: "", trigger_phrases: [], confidence: 0.9 } };

interface World {
  /** What Instagram answers for the Reel. */
  media?: Record<string, unknown> | Response;
  /** What Gemini writes, or its HTTP error. */
  gemini?: unknown | (() => Response);
  fileState?: () => Response;
  video?: () => Response;
  downloader?: () => Response;
  supadata?: () => Response;
}

interface Asked {
  contents: Array<{ parts: Array<Record<string, any>> }>;
  generationConfig: Record<string, unknown>;
}

type Route = [RegExp, (url: string, init?: RequestInit) => Response];

function fakeInstagram(w: World): Route[] {
  const REEL = { id: "r-1", caption: "Notion tips", media_url: "https://cdn.example/r-1.mp4", permalink: "https://ig/r-1" };
  const media = () => (w.media instanceof Response ? w.media.clone() : Response.json({ ...REEL, ...w.media }));
  const video = () => new Response(new Uint8Array(1000), { headers: { "content-type": "video/mp4" } });
  return [
    [/graph\.instagram\.com.*\/r-1\?fields=/, media],
    [/^https:\/\/cdn\.example\//, () => (w.video ?? video)()],
  ];
}

/** Gemini's Files API. */
function fakeFiles(w: World) {
  const deleted: string[] = [];
  const uploads: Array<{ command: string; offset: string | null; size: number }> = [];
  let files = 0;
  const upload = (_: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const command = headers.get("x-goog-upload-command")!;
    uploads.push({ command, offset: headers.get("x-goog-upload-offset"), size: (init?.body as Uint8Array | undefined)?.byteLength ?? 0 });
    if (!command.includes("finalize")) return new Response("");
    const name = `files/f${++files}`;
    return Response.json({ file: { name, uri: `https://gem/${name}` } });
  };
  const file = (url: string, init?: RequestInit) => {
    if (init?.method !== "DELETE") return w.fileState?.() ?? Response.json({ state: "ACTIVE" });
    deleted.push(url.split("/v1beta/")[1]);
    return new Response("{}");
  };
  const routes: Route[] = [
    [/\/upload\/v1beta\/files$/, () => new Response("{}", { headers: { "x-goog-upload-url": "https://upload.example/s" } })],
    [/^https:\/\/upload\.example\/s$/, upload],
    [/\/v1beta\/files\/\w+$/, file],
  ];
  return { routes, deleted, uploads };
}

function fakeModel(w: World) {
  const asked: Asked[] = [];
  const generate = (_: string, init?: RequestInit) => {
    asked.push(JSON.parse(String(init!.body)));
    if (typeof w.gemini === "function") return (w.gemini as () => Response)();
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(w.gemini ?? COURSE) }] } }] });
  };
  return { routes: [[/:generateContent/, generate]] as Route[], asked };
}

/** The downloader and Supadata. `outside` lists the requests to them, in order. */
function fakeFallbacks(w: World) {
  const outside: string[] = [];
  const unexpected = () => new Response("unexpected", { status: 500 });
  const downloader = (_: string, init?: RequestInit) => {
    outside.push(`downloader ${JSON.parse(String(init!.body)).url}`);
    return (w.downloader ?? unexpected)();
  };
  const supadata = (url: string) => {
    outside.push(`supadata ${new URL(url).searchParams.get("url")}`);
    return (w.supadata ?? unexpected)();
  };
  const routes: Route[] = [
    [/^https:\/\/dl\.example\/v1\/fetch$/, downloader],
    [/^https:\/\/api\.supadata\.ai\//, supadata],
  ];
  return { routes, outside };
}

/** Every service a Reel's analysis talks to: the first route whose pattern matches answers. */
function fakeWorld(w: World = {}) {
  const { routes: files, ...fileLog } = fakeFiles(w);
  const { routes: model, asked } = fakeModel(w);
  const { routes: fallbacks, outside } = fakeFallbacks(w);
  const routes = [...fakeInstagram(w), ...files, ...model, ...fallbacks];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const route = routes.find(([pattern]) => pattern.test(url));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return route[1](url, init);
  });
  return { spy, ...fileLog, asked, outside };
}

const sent: Array<{ media_id: string; delay?: number }> = [];
const q = {
  send: async (m: AnalyzeMessage, o?: { delaySeconds?: number }) => void sent.push({ media_id: m.media_id, delay: o?.delaySeconds }),
  sendBatch: async (ms: Iterable<{ body: AnalyzeMessage }>) => void [...ms].forEach((m) => sent.push({ media_id: m.body.media_id })),
};
const gem = () => ({ ...env, GEMINI_API_KEY: "gem-key", ANALYZE_Q: q }) as unknown as Env;
const row = async () => (await env.DB.prepare("SELECT * FROM reels WHERE media_id = 'r-1'").first<ReelRow>())!;
const cta = () => env.DB.prepare("SELECT * FROM ctas WHERE media_id = 'r-1'").first<CtaRow>();
const analysis = async () => JSON.parse((await row()).analysis!) as ReelAnalysis;
const set = (sql: string) => env.DB.prepare(`UPDATE reels SET ${sql} WHERE media_id = 'r-1'`).run();
const alerts = (spy: { mock: { calls: unknown[][] } }, event: string) => spy.mock.calls.filter((c) => String(c[0]).includes(event));

async function addQueued(source = "caption", script = "Caption: Notion tips") {
  await env.DB.prepare("INSERT INTO reels (media_id, keywords, dm_template, script, script_source, created_at) VALUES ('r-1', '[]', '', ?, ?, ?)")
    .bind(script, source, Date.now())
    .run();
  await queueAnalysis(gem(), "r-1", Date.now());
  sent.length = 0;
}

const NO_VIDEO = { media_url: undefined };
const busy = () => new Response("busy", { status: 503 });

beforeEach(async () => {
  await resetDb();
  await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
  sent.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe("analyzeReel", () => {
  it("watches the video: saves the analysis, the script and a CTA draft that is off", async () => {
    await addQueued();
    const { deleted, asked } = fakeWorld();
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "ready", analysis_error: null, script_source: "video", analysis_claim: null, permalink: "https://ig/r-1" });
    expect((await row()).script).toBe(
      "Voiceover: Comment COURSE aur main DM kar dunga\nOn screen: FREE\nStory: He shows his setup.\nLesson: Plan your day.\n\nCaption: Notion tips",
    );
    expect(await analysis()).toMatchObject({ basis: "video", language: "hinglish", topics: ["notion", "productivity"], cta: { type: "comment_for_dm" } });
    expect(await cta()).toMatchObject({
      source: "detected",
      offer: "free Notion course",
      example_phrases: '["COURSE"]',
      enabled: 0,
      dm_message: null,
      dm_link: null,
    });
    expect(deleted).toEqual(["files/f1"]);
    expect(asked[0].contents[0].parts[0]).toEqual({ file_data: { mime_type: "video/mp4", file_uri: "https://gem/files/f1" } });
    expect(asked[0].contents[0].parts[1].text).toContain("Notion tips");
    expect(asked[0].generationConfig).toMatchObject({ responseMimeType: "application/json", responseSchema: ANALYSIS_SCHEMA });
  });

  it("never replaces a script you wrote, or a CTA you saved", async () => {
    await addQueued("manual", "mine");
    await env.DB.prepare("INSERT INTO ctas (media_id, source, offer, enabled, updated_at) VALUES ('r-1', 'edited', 'my offer', 1, 1)").run();
    fakeWorld();
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "ready", script: "mine", script_source: "manual" });
    expect(await cta()).toMatchObject({ source: "edited", offer: "my offer", enabled: 1 });
  });

  it("drops its own draft when a new analysis finds no CTA", async () => {
    await addQueued();
    fakeWorld();
    await analyzeReel(gem(), "r-1");
    expect(await cta()).not.toBeNull();
    vi.restoreAllMocks();
    fakeWorld({ gemini: NO_CTA });
    await queueAnalysis(gem(), "r-1", Date.now());
    await analyzeReel(gem(), "r-1");
    expect(await cta()).toBeNull();
  });

  it("without a media_url asks for the video, and shows what the caption tells meanwhile", async () => {
    await addQueued();
    const { asked, uploads } = fakeWorld({ media: NO_VIDEO });
    const logs = vi.spyOn(console, "log");
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "needs_input", analysis_error: "no_media_url", script: "Caption: Notion tips", script_source: "caption" });
    // what was "said" can't be known from a caption, whatever the model claims
    expect(await analysis()).toMatchObject({ basis: "caption", voiceover: "", on_screen_text: "", cta: { where: "caption" } });
    expect(await cta()).toMatchObject({ source: "detected", enabled: 0 });
    expect(asked[0].contents[0].parts).toHaveLength(1);
    expect(uploads).toEqual([]);
    expect(alerts(logs, "analyze.needs_input")).toHaveLength(1);
  });

  it("with no media_url and no caption, still asks for the video", async () => {
    await addQueued("caption", "");
    const { asked } = fakeWorld({ media: { media_url: undefined, caption: undefined } });
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "needs_input", analysis: null });
    expect(asked).toEqual([]);
  });

  it("analyses the script a Reel already has when there is no video", async () => {
    await addQueued("manual", "Voiceover: meri kahani");
    const { asked } = fakeWorld({ media: NO_VIDEO });
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "ready", analysis_error: null, script: "Voiceover: meri kahani", script_source: "manual" });
    expect((await analysis()).basis).toBe("script");
    expect(asked[0].contents[0].parts[0].text).toContain("Voiceover: meri kahani\n\nCaption: Notion tips");
  });

  it("keeps an analysis made from the video when the video is gone later", async () => {
    await addQueued();
    fakeWorld();
    await analyzeReel(gem(), "r-1");
    vi.restoreAllMocks();
    const { asked } = fakeWorld({ media: NO_VIDEO });
    await queueAnalysis(gem(), "r-1", Date.now());
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis_status).toBe("ready");
    expect((await analysis()).basis).toBe("video");
    expect(asked).toEqual([]);
  });

  it.each([
    ["too big", { video: () => new Response("x", { headers: { "content-length": String(MAX_VIDEO_BYTES + 1) } }) }, "too_large"],
    ["not readable by Gemini", { fileState: () => Response.json({ state: "FAILED" }) }, "file_failed"],
  ])("asks for input when the video is %s", async (_, world, error) => {
    await addQueued();
    fakeWorld(world);
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis_status).toBe("needs_input");
    expect((await row()).analysis_error).toContain(error);
  });

  it("retries a temporary failure with growing delays, then fails and alerts once", async () => {
    await addQueued();
    const { deleted } = fakeWorld({ gemini: busy });
    const errors = vi.spyOn(console, "error");
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await analyzeReel(gem(), "r-1", (await row()).analysis_next_at!);
      if (i < MAX_ATTEMPTS - 1) expect(await row()).toMatchObject({ analysis_status: "queued", analysis_error: expect.stringContaining("generate_503") });
    }
    expect(sent.map((s) => s.delay! * 1000)).toEqual(RETRY_DELAYS_MS);
    expect((await row()).analysis_status).toBe("failed");
    expect(alerts(errors, "analyze.failed")).toHaveLength(1);
    expect(deleted).toHaveLength(MAX_ATTEMPTS); // no video left behind at Gemini
    expect((await row()).script).toBe("Caption: Notion tips");
  });

  it.each([
    ["Instagram is down", { media: new Response("{}", { status: 500 }) }, "instagram_transient"],
    ["the media_url expired", { video: () => new Response("", { status: 403 }) }, "download_403"],
    ["the answer is cut off", { gemini: () => Response.json({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"summ' }] } }] }) }, "bad_output:MAX_TOKENS"],
  ])("tries again when %s", async (_, world, error) => {
    await addQueued();
    fakeWorld(world);
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis_status).toBe("queued");
    expect((await row()).analysis_error).toContain(error);
  });

  it("drops a duplicate message, an early one, and one for a finished Reel", async () => {
    await addQueued();
    const { asked } = fakeWorld();
    await set(`analysis_next_at = ${Date.now() + 60 * 60_000}`);
    await analyzeReel(gem(), "r-1");
    expect(asked).toHaveLength(0);
    await set(`analysis_next_at = ${Date.now()}`);
    await Promise.all([analyzeReel(gem(), "r-1"), analyzeReel(gem(), "r-1")]);
    await analyzeReel(gem(), "r-1");
    expect(asked).toHaveLength(1);
  });

  it("an older run doesn't overwrite a Reel that was queued again meanwhile", async () => {
    await addQueued();
    fakeWorld({
      fileState: () => Response.json({ state: "ACTIVE" }),
      gemini: () => {
        throw new Error("replaced below");
      },
    });
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (!String(input).includes(":generateContent")) return base(input, init);
      await queueAnalysis(gem(), "r-1", Date.now());
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(COURSE) }] } }] });
    });
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "queued", analysis: null, script_source: "caption" });
    expect(await cta()).toBeNull();
  });
});

describe("analyzeReel, results that belong together", () => {
  it("a run replaced while it was saving leaves no script and no CTA behind", async () => {
    await addQueued();
    fakeWorld();
    // The Reel is queued again at the moment the old run writes its CTA.
    let requeued: Promise<unknown> | undefined;
    const DB = {
      prepare(sql: string) {
        if (sql.includes("INTO ctas")) requeued ??= queueAnalysis(gem(), "r-1", Date.now());
        const stmt = env.DB.prepare(sql);
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          const run = bound.run.bind(bound);
          bound.run = (async () => (await requeued, run())) as typeof bound.run;
          return bound;
        };
        return stmt;
      },
      batch: async (statements: D1PreparedStatement[]) => (await requeued, env.DB.batch(statements)),
    };
    await analyzeReel({ ...gem(), DB } as unknown as Env, "r-1");
    expect(requeued).toBeDefined();
    expect(await row()).toMatchObject({ analysis_status: "queued", analysis: null, script: "Caption: Notion tips", script_source: "caption" });
    expect(await cta()).toBeNull();
  });

  it("gives replies the caption of a Reel added by hand without a script", async () => {
    await addQueued();
    await set("script = NULL, script_source = NULL");
    fakeWorld({ media: NO_VIDEO });
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "needs_input", script: "Caption: Notion tips", script_source: "caption" });
  });

  it("drops its CTA draft when the caption it came from is gone", async () => {
    await addQueued();
    const world: World = { media: NO_VIDEO };
    fakeWorld(world);
    await analyzeReel(gem(), "r-1");
    expect(await cta()).not.toBeNull();
    world.media = { media_url: undefined, caption: undefined };
    await queueAnalysis(gem(), "r-1", Date.now());
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis).toBeNull();
    expect(await cta()).toBeNull();
  });

  it("drops the caption script when the caption is gone", async () => {
    await addQueued();
    fakeWorld({ media: { media_url: undefined, caption: undefined } });
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "needs_input", script: null, script_source: null });
  });

  it("keeps the caption script when Instagram couldn't tell us the caption", async () => {
    await addQueued();
    await queueAnalysis(gem(), "r-1", Date.now(), { upload: { name: "files/u1", uri: "https://gem/files/u1", mime: "video/mp4" } });
    fakeWorld({ media: new Response("{}", { status: 500 }), fileState: () => Response.json({ state: "FAILED" }) });
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "needs_input", script: "Caption: Notion tips", script_source: "caption" });
  });

  it("uses your script when the video keeps failing", async () => {
    await addQueued("manual", "Voiceover: meri kahani");
    fakeWorld({ video: () => new Response("", { status: 403 }) });
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis_status).toBe("ready");
    expect((await analysis()).basis).toBe("script");
  });

  it("a lost queue message doesn't fail the request: the row is queued", async () => {
    await addQueued();
    const down = { ...gem(), ANALYZE_Q: { send: async () => Promise.reject(new Error("queue down")) } } as unknown as Env;
    expect(await queueAnalysis(down, "r-1", Date.now())).toBe(true);
    expect((await row()).analysis_status).toBe("queued");
  });
});

describe("analyzeReel, fallbacks for Reels without a media_url", () => {
  const keys = { DOWNLOADER_URL: "https://dl.example/", DOWNLOADER_TOKEN: "t", SUPADATA_API_KEY: "sd" };
  const on = (over: Partial<Env> = {}) => ({ ...gem(), ...keys, REEL_FALLBACKS_ENABLED: "true", ...over }) as Env;
  const mp4 = () => new Response(new Uint8Array(1000), { headers: { "content-type": "video/mp4" } });
  const gone = () => Response.json({ error: "not_found", retryable: false }, { status: 404 });
  const down = () => Response.json({ error: "login_required", retryable: true }, { status: 503 });
  const speech = () => Response.json({ content: "ek kahani" });
  const mute = () => Response.json({ error: "transcript-unavailable" }, { status: 206 });

  it.each([undefined, "", "false", "1", "TRUE"])("makes no calls when the setting is %j, even with the keys present", async (value) => {
    await addQueued();
    const { outside } = fakeWorld({ media: NO_VIDEO, downloader: mp4, supadata: speech });
    await analyzeReel(on({ REEL_FALLBACKS_ENABLED: value }), "r-1");
    expect(outside).toEqual([]);
    expect(await row()).toMatchObject({ analysis_status: "needs_input", analysis_error: "no_media_url", script_source: "caption" });
  });

  it("downloads the video, and Gemini watches it", async () => {
    await addQueued();
    const { outside, deleted } = fakeWorld({ media: NO_VIDEO, downloader: mp4, supadata: speech });
    await analyzeReel(on(), "r-1");
    expect(outside).toEqual(["downloader https://ig/r-1"]);
    expect(await row()).toMatchObject({ analysis_status: "ready", script_source: "video" });
    expect((await analysis()).basis).toBe("video");
    expect(deleted).toEqual(["files/f1"]);
  });

  it.each([["gone", gone], ["down", down]])("falls back to Supadata when the Reel or the downloader is %s", async (_, downloader) => {
    await addQueued();
    const { outside } = fakeWorld({ media: NO_VIDEO, downloader, supadata: speech });
    await analyzeReel(on(), "r-1");
    expect(outside).toEqual(["downloader https://ig/r-1", "supadata https://ig/r-1"]);
    expect(await row()).toMatchObject({ analysis_status: "ready", script: "Voiceover: ek kahani\n\nCaption: Notion tips", script_source: "transcript" });
    expect((await analysis()).basis).toBe("script");
  });

  it("doesn't pay Supadata twice when Gemini is busy", async () => {
    await addQueued();
    const world: World = { media: NO_VIDEO, downloader: gone, supadata: speech, gemini: busy };
    const { outside } = fakeWorld(world);
    await analyzeReel(on(), "r-1");
    expect((await row()).analysis_status).toBe("queued");
    world.gemini = undefined;
    await analyzeReel(on(), "r-1", (await row()).analysis_next_at!);
    expect(await row()).toMatchObject({ analysis_status: "ready", script_source: "transcript" });
    expect(outside).toHaveLength(2);
  });

  it("doesn't ask Supadata again after its final answer, whatever fails next", async () => {
    await addQueued();
    const world: World = { media: NO_VIDEO, downloader: gone, supadata: mute, gemini: busy };
    const { outside } = fakeWorld(world);
    const retry = async () => analyzeReel(on(), "r-1", (await row()).analysis_next_at!);
    await retry();
    world.media = new Response("{}", { status: 500 });
    await retry();
    world.media = NO_VIDEO;
    await retry();
    world.gemini = undefined;
    await retry();
    expect(await row()).toMatchObject({ analysis_status: "needs_input", analysis_attempts: 4 });
    expect((await row()).analysis_error).toMatch(/^no_media_url; downloader_not_found; supadata_206/);
    expect(outside).toEqual(["downloader https://ig/r-1", "supadata https://ig/r-1"]);
    // Asked for by you: a fresh start.
    await queueAnalysis(on(), "r-1", Date.now());
    await retry();
    expect(outside).toHaveLength(4);
  });

  it.each(["while reading the caption", "on a later try"])("doesn't ask Supadata again when the worker dies %s", async (when) => {
    await addQueued();
    const world: World = { media: NO_VIDEO, downloader: gone, supadata: mute, gemini: busy };
    const { outside } = fakeWorld(world);
    if (when === "on a later try") {
      await analyzeReel(on(), "r-1");
    } else {
      // The worker stops for good here: nothing after this reaches the database.
      let died = () => {};
      const dead = new Promise<void>((resolve) => (died = resolve));
      world.gemini = () => (died(), new Response(new ReadableStream()));
      void analyzeReel(on(), "r-1");
      await dead;
    }
    await set("analysis_status = 'analyzing', analysis_claim = 'dead', analysis_updated_at = 1");
    await requeueStaleAnalyses(on(), Date.now());
    expect((await row()).analysis_error).toMatch(/^no_media_url; .*worker_lost$/);
    world.gemini = undefined;
    await analyzeReel(on(), "r-1");
    expect((await row()).analysis_status).toBe("needs_input");
    expect(outside).toHaveLength(2);
  });

  it("asks for input when both fail", async () => {
    await addQueued();
    fakeWorld({ media: NO_VIDEO, downloader: gone, supadata: mute });
    await analyzeReel(on(), "r-1");
    const { analysis_status, analysis_error, script } = await row();
    expect(analysis_status).toBe("needs_input");
    expect(analysis_error).toMatch(/^no_media_url; downloader_not_found; supadata_206/);
    expect(script).toBe("Caption: Notion tips");
  });

  it("retries while both are only down, then asks for input", async () => {
    await addQueued();
    fakeWorld({ media: NO_VIDEO, downloader: down, supadata: busy });
    const errors = vi.spyOn(console, "error");
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await analyzeReel(on(), "r-1", (await row()).analysis_next_at!);
      expect((await row()).analysis_status).toBe("queued");
    }
    await analyzeReel(on(), "r-1", (await row()).analysis_next_at!);
    expect((await row()).analysis_status).toBe("needs_input");
    expect(alerts(errors, "downloader.login_required").length).toBeGreaterThan(0);
  });

  it("tells you when the downloader's URL or token is wrong", async () => {
    await addQueued();
    fakeWorld({ media: NO_VIDEO, downloader: () => new Response("no", { status: 401 }), supadata: speech });
    const errors = vi.spyOn(console, "error");
    await analyzeReel(on(), "r-1");
    expect(alerts(errors, "downloader.misconfigured")).toHaveLength(1);
    expect((await row()).analysis_status).toBe("ready");
  });

  it("isn't used for a Reel with a video, or one with your own script", async () => {
    await addQueued();
    const world: World = { downloader: mp4, supadata: speech };
    const { outside } = fakeWorld(world);
    await analyzeReel(on(), "r-1");
    await set("script = 'mine', script_source = 'manual', analysis = NULL");
    world.media = NO_VIDEO;
    await queueAnalysis(on(), "r-1", Date.now());
    await analyzeReel(on(), "r-1");
    expect(outside).toEqual([]);
    expect(await row()).toMatchObject({ analysis_status: "ready", script: "mine", script_source: "manual" });
  });

  it("never replaces a script you paste while Supadata is working", async () => {
    await addQueued();
    fakeWorld({ media: NO_VIDEO, downloader: gone, supadata: speech });
    const DB = {
      batch: env.DB.batch.bind(env.DB),
      prepare(sql: string) {
        const stmt = env.DB.prepare(sql);
        if (!sql.includes("'transcript'")) return stmt;
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = bind(...values);
          const run = bound.run.bind(bound);
          bound.run = (async () => (await set("script = 'mine', script_source = 'manual'"), run())) as typeof bound.run;
          return bound;
        };
        return stmt;
      },
    };
    await analyzeReel(on({ DB: DB as unknown as D1Database }), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "ready", script: "mine", script_source: "manual" });
  });
});

describe("requeueStaleAnalyses", () => {
  it("alerts once when the worker died on the last try", async () => {
    await addQueued();
    await set(`analysis_status = 'analyzing', analysis_updated_at = 1, analysis_attempts = ${MAX_ATTEMPTS}`);
    const errors = vi.spyOn(console, "error");
    await requeueStaleAnalyses(gem(), Date.now());
    await requeueStaleAnalyses(gem(), Date.now());
    expect(alerts(errors, "analyze.failed")).toHaveLength(1);
    expect((await row()).analysis_error).toBe("worker_lost");
  });

  it("requeues a run whose worker died and a lost message, and leaves live ones alone", async () => {
    await addQueued();
    const now = Date.now();
    expect(await requeueStaleAnalyses(gem(), now)).toBe(0);
    expect(await requeueStaleAnalyses(gem(), now + 60 * 60_000)).toBe(1); // lost message
    await set(`analysis_status = 'analyzing', analysis_updated_at = ${now}, analysis_attempts = 1`);
    expect(await requeueStaleAnalyses(gem(), now + RUN_LOST_AFTER_MS - 1000)).toBe(0);
    expect(await requeueStaleAnalyses(gem(), now + RUN_LOST_AFTER_MS + 1000)).toBe(1);
    expect((await row()).analysis_status).toBe("queued");
    await set(`analysis_status = 'analyzing', analysis_updated_at = ${now}, analysis_attempts = ${MAX_ATTEMPTS}`);
    expect(await requeueStaleAnalyses(gem(), now + RUN_LOST_AFTER_MS + 1000)).toBe(0);
    expect((await row()).analysis_status).toBe("failed");
  });
});

describe("admin: a Reel that needs input", () => {
  const call = (method: string, path: string, body?: BodyInit, type = "application/json") =>
    handleAdmin(
      new Request(`https://w.test/admin/reels${path}`, { method, body, headers: { authorization: `Bearer ${env.ADMIN_TOKEN}`, "content-type": type } }),
      gem(),
    );
  const needsInput = async () => {
    await addQueued();
    await set("analysis_status = 'needs_input', analysis_error = 'no_media_url', caption = 'Notion tips'");
  };

  it("takes the creator's video, analyses it and deletes it from Gemini", async () => {
    await needsInput();
    const { deleted, uploads, spy } = fakeWorld({ media: NO_VIDEO });
    const res = await call("POST", "/r-1/video", new Uint8Array(500), "video/quicktime");
    expect(res.status).toBe(202);
    expect(uploads).toEqual([{ command: "upload, finalize", offset: "0", size: 500 }]);
    expect(sent).toHaveLength(1);
    await analyzeReel(gem(), "r-1");
    expect(await row()).toMatchObject({ analysis_status: "ready", script_source: "video", analysis_upload: null });
    expect(deleted).toEqual(["files/f1"]);
    expect(spy.mock.calls.filter((c) => String(c[0]).includes("graph.instagram.com"))).toHaveLength(0);

    const shown = (await (await call("GET", "/r-1")).json()) as any;
    expect(shown.reel).toMatchObject({ analysis_status: "ready", analysis: { basis: "video" } });
    expect(shown.cta).toMatchObject({ example_phrases: ["COURSE"], enabled: false });
  });

  it("keeps the uploaded video for a retry, and asks again when it has expired", async () => {
    await needsInput();
    const world: World = { media: NO_VIDEO, gemini: busy };
    const { deleted } = fakeWorld(world);
    await call("POST", "/r-1/video", new Uint8Array(500), "video/mp4");
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis_upload).toContain("files/f1");
    expect(deleted).toEqual([]);
    world.gemini = COURSE;
    world.fileState = () => new Response("", { status: 403 });
    await analyzeReel(gem(), "r-1", (await row()).analysis_next_at!);
    expect(await row()).toMatchObject({ analysis_status: "needs_input", analysis_error: "file_expired", analysis_upload: null });
  });

  it("a pasted script takes over from an uploaded video that keeps failing", async () => {
    await needsInput();
    const { deleted } = fakeWorld({ media: NO_VIDEO, fileState: busy });
    await call("POST", "/r-1/video", new Uint8Array(500), "video/mp4");
    await set("analysis_status = 'failed'");
    await call("POST", "", JSON.stringify({ media_id: "r-1", script: "Voiceover: meri kahani" }));
    expect(deleted).toEqual(["files/f1"]);
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis_status).toBe("ready");
    expect((await analysis()).basis).toBe("script");
  });

  it("refuses what isn't a video, is too big, empty, or for an unknown Reel", async () => {
    await needsInput();
    fakeWorld();
    expect((await call("POST", "/r-1/video", "{}")).status).toBe(415);
    expect((await call("POST", "/r-1/video", undefined, "video/mp4")).status).toBe(400);
    expect((await call("POST", "/nope/video", new Uint8Array(5), "video/mp4")).status).toBe(404);
    const big = new Request("https://w.test/admin/reels/r-1/video", {
      method: "POST",
      body: "x",
      headers: { authorization: `Bearer ${env.ADMIN_TOKEN}`, "content-type": "video/mp4", "content-length": String(MAX_VIDEO_BYTES + 1) },
    });
    expect((await handleAdmin(big, gem())).status).toBe(413);
    expect((await row()).analysis_status).toBe("needs_input");
  });

  it("a pasted script is analysed; without needing input it isn't", async () => {
    await needsInput();
    const body = JSON.stringify({ media_id: "r-1", script: "Voiceover: meri kahani" });
    expect(((await (await call("POST", "", body)).json()) as any).reel).toMatchObject({ analysis_status: "queued", script_source: "manual" });
    fakeWorld({ media: NO_VIDEO });
    await analyzeReel(gem(), "r-1");
    expect((await row()).analysis_status).toBe("ready");
    sent.length = 0;
    await call("POST", "", body);
    expect(sent).toEqual([]);
  });

  it("analyses a Reel again on request", async () => {
    await addQueued();
    await set("analysis_status = 'failed'");
    expect((await call("POST", "/r-1/analyze")).status).toBe(202);
    expect(await row()).toMatchObject({ analysis_status: "queued", analysis_attempts: 0 });
    expect((await call("POST", "/nope/analyze")).status).toBe(404);
    expect((await call("GET", "/nope")).status).toBe(404);
  });
});

describe("uploadVideo", () => {
  const stream = (...sizes: number[]) =>
    new ReadableStream<Uint8Array>({ start: (c) => (sizes.forEach((n, i) => c.enqueue(new Uint8Array(n).fill(i + 1))), c.close()) });

  it("sends chunks in order and finalizes with the last one", async () => {
    const { uploads } = fakeWorld();
    expect(await uploadVideo("k", stream(7, 9, 4), "video/mp4", fetch, 8)).toMatchObject({ ok: true, file: { name: "files/f1", mime: "video/mp4" } });
    expect(uploads.map((u) => [u.command, u.offset, u.size])).toEqual([["upload", "0", 8], ["upload", "8", 8], ["upload, finalize", "16", 4]]);
  });

  it("finalizes with a full chunk when the size is an exact multiple", async () => {
    const { uploads } = fakeWorld();
    await uploadVideo("k", stream(16), "video/mp4", fetch, 8);
    expect(uploads.map((u) => [u.command, u.size])).toEqual([["upload", 8], ["upload, finalize", 8]]);
  });

  it("cancels a stream that breaks, is empty, or passes the limit without saying so", async () => {
    const { uploads } = fakeWorld();
    const broken = new ReadableStream<Uint8Array>({ start: (c) => c.error(new Error("reset")) });
    expect(await uploadVideo("k", broken, "video/mp4")).toMatchObject({ ok: false, kind: "transient", error: expect.stringContaining("download_body") });
    expect(await uploadVideo("k", stream(), "video/mp4")).toMatchObject({ ok: false, kind: "unusable", error: "empty_video" });
    const mb = new Uint8Array(10 * 1024 * 1024);
    let n = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => (n++, c.enqueue(mb)) });
    expect(await uploadVideo("k", endless, "video/mp4")).toMatchObject({ ok: false, kind: "unusable", error: expect.stringContaining("too_large") });
    expect(n).toBeLessThan(15);
    expect(uploads.filter((u) => u.command === "cancel")).toHaveLength(3);
  });

  it("a download that can't start is worth retrying", async () => {
    expect(await openVideo("u", async () => Promise.reject(new TypeError("network")))).toMatchObject({ ok: false, kind: "transient" });
  });
});

describe("analysis output", () => {
  it("refuses what isn't an analysis and clamps what is", () => {
    for (const bad of ["", "null", "[]", "{}", '{"summary":"  "}']) expect(parseAnalysis(bad, "video")).toBeNull();
    const a = parseAnalysis(JSON.stringify({ ...COURSE, cta: { ...COURSE.cta, confidence: 7, where: "billboard" } }), "video")!;
    expect(a.cta).toMatchObject({ confidence: 1, where: null });
  });

  it("treats a type without found, or an unknown type, as no CTA", () => {
    for (const over of [{ found: false }, { type: "buy_now" }]) {
      expect(parseAnalysis(JSON.stringify({ ...COURSE, cta: { ...COURSE.cta, ...over } }), "video")!.cta).toMatchObject({ found: false, type: "none", offer: "" });
    }
  });

  it("cuts a long voiceover, not the story and lesson", () => {
    const a = { ...parseAnalysis(JSON.stringify(COURSE), "video")!, voiceover: "शब्द ".repeat(3000) };
    const script = scriptFromAnalysis(a, "c".repeat(2200))!;
    expect(script.length).toBeLessThanOrEqual(MAX_SCRIPT_CHARS);
    expect(script).toContain("Lesson: Plan your day.");
  });

  it("uses the caption as the script until the video is read", () => {
    expect(captionScript("  Har pyaar 💔 ")).toBe("Caption: Har pyaar 💔");
    expect(captionScript("")).toBeNull();
  });
});
