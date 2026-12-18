/**
 * For a Reel Instagram gives no media_url for: our yt-dlp downloader, then
 * Supadata. Off by default, and for our own account only, never other
 * creators' Reels (docs/PRODUCT_PLAN.md, 6.2).
 */
import { notify } from "./alerts";
import { downloaderOn, fetchFromDownloader, isSetupError } from "./downloader";
import { log } from "./log";
import { supadataScript } from "./supadata";
import type { Env } from "./types";

/** Marks, in analysis_error, that Supadata's answer for this Reel won't change. */
export const FINAL = "supadata_final";

export interface PublicReel {
  media_id: string;
  url: string;
  caption: string | null;
}

/** `temporary`: the same question may get an answer later. */
export interface Miss {
  ok: false;
  error: string;
  temporary: boolean;
}

/** Off unless the setting itself says "true": having the keys is not enough. */
export function fallbacksOn(env: Env): boolean {
  return env.REEL_FALLBACKS_ENABLED === "true";
}

/** The video, why there is none, or null when the downloader isn't set up. */
export async function askDownloader(env: Env, reel: PublicReel) {
  if (!downloaderOn(env)) return null;
  const video = await fetchFromDownloader(env, reel.url);
  if (video.ok) return video;
  const { error, retryable } = video;
  log("warn", "analyze.downloader_failed", { media_id: reel.media_id, error, retryable });
  await alertDownloader(env, reel, error);
  const miss: Miss = { ok: false, error: `downloader_${error}`, temporary: retryable || isSetupError(error) };
  return miss;
}

/** What was said in the Reel, why we don't know, or null when Supadata isn't set up. Costs credits. */
export async function askSupadata(env: Env, reel: PublicReel) {
  if (!env.SUPADATA_API_KEY) return null;
  const res = await supadataScript(env.SUPADATA_API_KEY, reel.url, reel.caption);
  if (res.ok) return res;
  const { error, final } = res;
  log("warn", "analyze.supadata_failed", { media_id: reel.media_id, error, final });
  const miss: Miss = { ok: false, error: final ? `${error}; ${FINAL}` : error, temporary: !final };
  return miss;
}

/** Tell the owner, once a day at most, about what only they can fix. */
async function alertDownloader(env: Env, { media_id }: PublicReel, error: string) {
  const opts = { level: "error" as const, cooldownS: 24 * 60 * 60 };
  if (isSetupError(error)) {
    const text = `The video downloader refused us (${error}): check DOWNLOADER_URL and DOWNLOADER_TOKEN (the same value as DOWNLOADER_TOKEN in the downloader's .env).`;
    await notify(env, "downloader.misconfigured", text, { media_id, error }, opts);
  } else if (error === "login_required") {
    const text = "The video downloader needs a fresh Instagram login: export the spare account's cookies to secrets/cookies.txt on the VPS.";
    await notify(env, "downloader.login_required", text, { media_id, error }, opts);
  }
}
