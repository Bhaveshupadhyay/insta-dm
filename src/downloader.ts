/**
 * A Reel's video from our own yt-dlp service (the video-downloader repo, on the
 * VPS), for Reels Instagram gives no media_url for (copyrighted audio). Off by
 * default, and for our own account only: see fallbacksOn in fallbacks.ts.
 *
 *   POST <DOWNLOADER_URL>/v1/fetch {url}   Authorization: Bearer <DOWNLOADER_TOKEN>
 *     200  the video bytes
 *     4xx/5xx {error, retryable}   e.g. not_found (final), login_required (cookies expired)
 *
 * With DOWNLOADER_ACCESS_ID/SECRET it also sends a Cloudflare Access service token.
 */
import { MAX_VIDEO_BYTES } from "./gemini-files";
import type { Env } from "./types";

/** yt-dlp may take 90 s, plus the transfer (as fast as Gemini takes the video). */
const TIMEOUT_MS = 4 * 60_000;

export type DownloaderResult =
  | { ok: true; body: ReadableStream<Uint8Array>; mime: string }
  /** `retryable`: the same request may work later (server down, cookies expired, rate-limited). */
  | { ok: false; error: string; retryable: boolean };

/**
 * The Worker's own settings are wrong (DOWNLOADER_URL, DOWNLOADER_TOKEN or the
 * Access token), not the Reel: a wrong token gets "unauthorized", a wrong host
 * or path gets a plain 404/405, and Cloudflare Access answers with its login
 * page. You have to fix it.
 */
export function isSetupError(error: string): boolean {
  return (
    error === "unauthorized" ||
    error === "bad_request" ||
    /^http_(401|403|404|405)$/.test(error) ||
    error.startsWith("not_video:")
  );
}

export function downloaderOn(env: Env): boolean {
  return Boolean(env.DOWNLOADER_URL && env.DOWNLOADER_TOKEN);
}

/** Opens the video; uploadVideo reads it and checks its size again. Never throws. */
export async function fetchFromDownloader(env: Env, reelUrl: string, fetchImpl: typeof fetch = fetch): Promise<DownloaderResult> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${env.DOWNLOADER_TOKEN}`,
    "content-type": "application/json",
  };
  if (env.DOWNLOADER_ACCESS_ID && env.DOWNLOADER_ACCESS_SECRET) {
    headers["cf-access-client-id"] = env.DOWNLOADER_ACCESS_ID;
    headers["cf-access-client-secret"] = env.DOWNLOADER_ACCESS_SECRET;
  }
  let res: Response;
  try {
    res = await fetchImpl(`${env.DOWNLOADER_URL!.replace(/\/$/, "")}/v1/fetch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: reelUrl }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, error: `network: ${String(err)}`, retryable: true };
  }

  if (!res.ok) {
    const parsed: unknown = await res.json().catch(() => null);
    const body = (parsed && typeof parsed === "object" ? parsed : {}) as { error?: unknown; retryable?: unknown };
    const error = typeof body.error === "string" ? body.error : `http_${res.status}`;
    // Without a JSON answer (Cloudflare's own error page), trust the status.
    const retryable = typeof body.retryable === "boolean" ? body.retryable : res.status === 429 || res.status >= 500;
    return { ok: false, error, retryable };
  }
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  // Cloudflare Access answers its login page with 200 when the service token is wrong.
  if (!type.startsWith("video/")) {
    await cancel(res);
    return { ok: false, error: `not_video:${type || "none"}`, retryable: true };
  }
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_VIDEO_BYTES) {
    await cancel(res);
    return { ok: false, error: `too_large:${length}`, retryable: false };
  }
  if (!res.body) return { ok: false, error: "empty_video", retryable: true };
  return { ok: true, body: res.body as ReadableStream<Uint8Array>, mime: type };
}

/** Drop an unread body; a body that already broke can't be cancelled, which is fine. */
async function cancel(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // the result we return doesn't depend on it
  }
}
