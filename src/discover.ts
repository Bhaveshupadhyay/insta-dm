/**
 * Hourly, before the polling sweep: find Reels you posted that aren't in the
 * `reels` table yet, add them, and write each one's script.
 *
 * Instagram sends no webhook for a new post, so this is the only way to learn
 * about one. A new Reel is added with:
 *   - public replies on (public_reply_rate 1);
 *   - no DM (empty dm_template): nobody is DM'd until you set a link with
 *     POST /admin/reels {media_id, keywords, dm_template};
 *   - its caption as the script at once, then Gemini watches the video and
 *     replaces it (script_source "video"). Instagram gives no media_url for
 *     Reels with copyrighted audio: for those our yt-dlp service
 *     (DOWNLOADER_URL) downloads the video for Gemini, and if it can't,
 *     Supadata transcribes the Reel from its URL (script_source "transcript").
 *     A temporary failure is tried again for a day; a final one (no speech,
 *     no SUPADATA_API_KEY) marks the Reel "caption_only" and alerts you once
 *     to set the script yourself.
 * A script you set yourself (script_source "manual") is never overwritten.
 *
 * The sweep that runs right after picks up comments made before the Reel was
 * known (the webhook drops comments on Reels it doesn't know).
 */
import { notify } from "./alerts";
import { EXPIRE_AFTER_MS } from "./consumer";
import { listRecentMedia, parseIgTime, type IgMedia } from "./instagram";
import { downloaderOn, fetchFromDownloader, isSetupError } from "./downloader";
import { log } from "./log";
import { HOUR_MS } from "./ratelimit";
import { supadataScript } from "./supadata";
import { captionScript, downloadVideo, transcribeVideo } from "./transcribe";
import type { Env, ReelRow } from "./types";
import { resetReelCache } from "./webhook";

/** How long after it was found a Reel's video is retried. */
export const VIDEO_RETRY_MS = 24 * HOUR_MS;
/** Each transcription takes up to ~1–2 min; keep one cron run short. */
const TRANSCRIBE_PER_RUN = 2;

export interface DiscoverResult {
  added: string[];
  transcribed: string[];
  failed: Array<{ media_id: string; error: string }>;
}

export function isReel(m: IgMedia): boolean {
  return m.media_product_type === "REELS" || (m.media_product_type === undefined && m.media_type === "VIDEO");
}

/** First line of the caption, for the title. */
export function titleFrom(caption: string | undefined): string | null {
  const line = caption?.split("\n").map((l) => l.trim()).find(Boolean);
  return line ? line.slice(0, 120) : null;
}

export async function discoverReels(
  env: Env,
  token: string,
  now: number,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscoverResult> {
  const out: DiscoverResult = { added: [], transcribed: [], failed: [] };
  const { result, media } = await listRecentMedia(env, token);
  if (result.outcome !== "ok") {
    log("warn", "discover.list_failed", { outcome: result.outcome, status: result.status, code: result.code });
    return out;
  }

  const reels = media.filter((m) => isReel(m) && (parseIgTime(m.timestamp) ?? now) > now - EXPIRE_AFTER_MS);
  if (reels.length === 0) return out;

  const known = new Map<string, Pick<ReelRow, "media_id" | "script_source" | "created_at">>();
  const { results } = await env.DB.prepare(
    `SELECT media_id, script_source, created_at FROM reels WHERE media_id IN (${reels.map(() => "?").join(",")})`,
  )
    .bind(...reels.map((m) => m.id))
    .all<Pick<ReelRow, "media_id" | "script_source" | "created_at">>();
  for (const r of results) known.set(r.media_id, r);

  // 1. Add the new ones, with the caption as their script for now.
  for (const m of reels) {
    if (known.has(m.id)) continue;
    const script = captionScript(m.caption);
    await env.DB.prepare(
      `INSERT INTO reels (media_id, title, keywords, dm_template, faq, script, script_source, public_reply_rate, enabled, created_at)
       VALUES (?, ?, '[]', '', NULL, ?, 'caption', 1, 1, ?)
       ON CONFLICT(media_id) DO NOTHING`,
    )
      .bind(m.id, titleFrom(m.caption), script, now)
      .run();
    known.set(m.id, { media_id: m.id, script_source: "caption", created_at: now });
    out.added.push(m.id);
    await notify(
      env,
      "discover.reel_added",
      `New Reel found: ${m.permalink ?? m.id}. Public replies are on; no DMs until you set a link (POST /admin/reels with media_id ${m.id}, keywords and dm_template).`,
      { media_id: m.id },
      "info",
    );
  }
  if (out.added.length) resetReelCache();

  // 2. Write the script from the video, for Reels that only have their caption.
  //    With media_url: Gemini watches the video. Without (copyrighted audio):
  //    see scriptWithoutMediaUrl.
  //    A Reel with a video needs Gemini; one without goes to the downloader or
  //    Supadata, or gives up at once when neither is set up.
  const due: IgMedia[] = [];
  for (const m of reels) {
    const r = known.get(m.id)!;
    if (r.script_source !== "caption") continue;
    if (r.created_at > now - VIDEO_RETRY_MS) {
      if (!m.media_url || env.GEMINI_API_KEY) due.push(m);
    } else if (!m.media_url) {
      // tried for a day without luck (e.g. the downloader kept failing): stop, and tell you once
      await giveUp(env, m, "retried_for_a_day");
    }
  }
  let attempts = 0;
  for (const m of due) {
    // A Reel with nothing to fetch (no video, no way to get one) fails at once
    // and doesn't use up one of this run's attempts.
    const fetches = Boolean(m.media_url) || Boolean(m.permalink && ((downloaderOn(env) && env.GEMINI_API_KEY) || env.SUPADATA_API_KEY));
    if (fetches && attempts++ >= TRANSCRIBE_PER_RUN) break;
    let res: ScriptResult;
    if (m.media_url && env.GEMINI_API_KEY) {
      const video = await downloadVideo(m.media_url, fetchImpl);
      const r = video.ok ? await transcribeVideo(env.GEMINI_API_KEY, env.GEMINI_VIDEO_MODEL, video, m.caption ?? null, fetchImpl) : video;
      res = r.ok ? { ...r, source: "video" } : { ...r, final: false };
    } else {
      res = await scriptWithoutMediaUrl(env, m, known.get(m.id)!.created_at, now, fetchImpl);
    }
    if (!res.ok) {
      out.failed.push({ media_id: m.id, error: res.error });
      if (res.final) await giveUp(env, m, res.error);
      continue;
    }
    // Only replace a caption script: you may have set one yourself meanwhile.
    const saved = await env.DB.prepare("UPDATE reels SET script = ?, script_source = ? WHERE media_id = ? AND script_source = 'caption'")
      .bind(res.script, res.source, m.id)
      .run();
    if (saved.meta.changes > 0) out.transcribed.push(m.id);
  }

  log("info", "discover.done", { ...out, failed: out.failed.length ? out.failed : undefined });
  return out;
}

type ScriptResult = { ok: true; script: string; source: string } | { ok: false; error: string; final: boolean };

/**
 * A Reel Instagram gives no media_url for. First our downloader fetches the
 * video for Gemini. If it can't, Supadata transcribes the spoken words. While
 * the downloader's failure is temporary (server down, cookies expired) the
 * Reel waits for it, for half the retry window, before settling for Supadata.
 */
async function scriptWithoutMediaUrl(env: Env, m: IgMedia, createdAt: number, now: number, fetchImpl: typeof fetch): Promise<ScriptResult> {
  const caption = m.caption ?? null;
  let downloaderFailure: { error: string; final: boolean } | null = null;

  if (downloaderOn(env) && env.GEMINI_API_KEY && m.permalink) {
    const video = await fetchFromDownloader(env, m.permalink, fetchImpl);
    if (video.ok) {
      const r = await transcribeVideo(env.GEMINI_API_KEY, env.GEMINI_VIDEO_MODEL, video, caption, fetchImpl);
      return r.ok ? { ...r, source: "video" } : { ...r, final: false };
    }
    // A setup error is ours to fix, not the Reel's: wait for the fix, like a temporary failure.
    const setup = isSetupError(video.error);
    const retryable = video.retryable || setup;
    log("warn", "discover.downloader_failed", { media_id: m.id, error: video.error, retryable, setup });
    if (setup) {
      await notify(
        env,
        "downloader.misconfigured",
        `The video downloader refused the Worker (${video.error}): check DOWNLOADER_URL and DOWNLOADER_TOKEN (the same value as DOWNLOADER_TOKEN in the VPS's .env). Reels without a video wait for it for 12 hours, then fall back to Supadata.`,
        { media_id: m.id, error: video.error },
        { level: "error", cooldownS: 24 * 60 * 60 },
      );
    } else if (video.error === "login_required") {
      await notify(
        env,
        "downloader.login_required",
        "The video downloader needs a fresh Instagram login: export the spare account's cookies to secrets/cookies.txt on the VPS.",
        { media_id: m.id },
        { level: "error", cooldownS: 24 * 60 * 60 },
      );
    }
    downloaderFailure = { error: `downloader_${video.error}`, final: !retryable };
    if (retryable && createdAt > now - VIDEO_RETRY_MS / 2) return { ok: false, ...downloaderFailure };
  }

  if (env.SUPADATA_API_KEY && m.permalink) {
    const r = await supadataScript(env.SUPADATA_API_KEY, m.permalink, caption, fetchImpl);
    return r.ok ? { ...r, source: "transcript" } : r;
  }
  if (downloaderFailure) return { ok: false, ...downloaderFailure };
  return { ok: false, error: env.SUPADATA_API_KEY ? "no_media_url_or_permalink" : "no_media_url", final: true };
}

/** Stop trying a Reel's video: keep its caption script and tell the owner once. */
async function giveUp(env: Env, m: IgMedia, error: string) {
  const { meta } = await env.DB.prepare("UPDATE reels SET script_source = 'caption_only' WHERE media_id = ? AND script_source = 'caption'")
    .bind(m.id)
    .run();
  if (!meta.changes) return;
  await notify(
    env,
    "discover.script_unavailable",
    `Couldn't get the script of ${m.permalink ?? m.id} (${error}); replies use its caption. Set it yourself: node scripts/push-script.mjs <script.md> ${m.id}`,
    { media_id: m.id, error },
    "info",
  );
}
