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
 *     replaces it. If that fails, the next runs try again for a day.
 * A script you set yourself (script_source "manual") is never overwritten.
 *
 * The sweep that runs right after picks up comments made before the Reel was
 * known (the webhook drops comments on Reels it doesn't know).
 */
import { notify } from "./alerts";
import { EXPIRE_AFTER_MS } from "./consumer";
import { listRecentMedia, parseIgTime, type IgMedia } from "./instagram";
import { log } from "./log";
import { HOUR_MS } from "./ratelimit";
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
  if (!env.GEMINI_API_KEY) return out;
  const due = reels.filter((m) => {
    const r = known.get(m.id)!;
    return r.script_source === "caption" && r.created_at > now - VIDEO_RETRY_MS;
  });
  let attempts = 0;
  for (const m of due) {
    // A Reel with no downloadable video (e.g. licensed music) keeps its
    // caption script and doesn't use up one of this run's attempts.
    if (!m.media_url) {
      out.failed.push({ media_id: m.id, error: "no_media_url" });
      continue;
    }
    if (attempts++ >= TRANSCRIBE_PER_RUN) break;
    const video = await downloadVideo(m.media_url, fetchImpl);
    const res = video.ok
      ? await transcribeVideo(env.GEMINI_API_KEY, env.GEMINI_VIDEO_MODEL, video, m.caption ?? null, fetchImpl)
      : video;
    if (!res.ok) {
      out.failed.push({ media_id: m.id, error: res.error });
      continue;
    }
    // Only replace a caption script: you may have set one yourself meanwhile.
    const saved = await env.DB.prepare("UPDATE reels SET script = ?, script_source = 'video' WHERE media_id = ? AND script_source = 'caption'")
      .bind(res.script, m.id)
      .run();
    if (saved.meta.changes > 0) out.transcribed.push(m.id);
  }

  log("info", "discover.done", { ...out, failed: out.failed.length ? out.failed : undefined });
  return out;
}
