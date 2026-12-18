import { describe, expect, it } from "vitest";
import { fetchFromDownloader, isSetupError } from "../src/downloader";
import { MAX_VIDEO_BYTES } from "../src/gemini-files";
import { supadataScript } from "../src/supadata";
import type { Env } from "../src/types";

const DL = "https://dl.example";
const mp4 = () => new Response(new Uint8Array(1000), { headers: { "content-type": "video/mp4" } });
const dlError = (status: number, error: string, retryable: boolean) => Response.json({ error, retryable }, { status });
const noSleep = async () => undefined;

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
    const video = await call(mp4());
    expect(video).toMatchObject({ ok: true, mime: "video/mp4" });
    expect((await new Response((video as { body: ReadableStream }).body).arrayBuffer()).byteLength).toBe(1000);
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
