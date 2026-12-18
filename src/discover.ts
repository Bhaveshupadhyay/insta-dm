/**
 * Every 15 minutes, and before the hourly polling sweep: find Reels you posted
 * that aren't in the `reels` table yet, add them, and queue their analysis
 * (src/analyze.ts).
 *
 * Instagram sends no webhook for a new post, so this is the only way to learn
 * about one. A new Reel is added with:
 *   - public replies on (public_reply_rate 1);
 *   - no DM (empty dm_template): nobody is DM'd until you set a link with
 *     POST /admin/reels {media_id, keywords, dm_template};
 *   - its caption as the script, until the analysis writes the real one.
 *
 * The hourly sweep picks up comments made before the Reel was known (the
 * webhook drops comments on Reels it doesn't know).
 */
import { notify } from "./alerts";
import { captionScript } from "./analysis";
import { mediaColumns, queueAnalysis } from "./analyze";
import { EXPIRE_AFTER_MS } from "./consumer";
import { listRecentMedia, parseIgTime, type IgMedia } from "./instagram";
import { log } from "./log";
import type { Env, ReelRow } from "./types";
import { resetReelCache } from "./webhook";

export interface DiscoverResult {
  added: string[];
  /** Reels whose analysis was queued: the new ones, and known ones never analysed. */
  queued: string[];
}

export function isReel(m: IgMedia): boolean {
  return m.media_product_type === "REELS" || (m.media_product_type === undefined && m.media_type === "VIDEO");
}

/** First line of the caption, for the title. */
export function titleFrom(caption: string | undefined): string | null {
  const line = caption?.split("\n").map((l) => l.trim()).find(Boolean);
  return line ? line.slice(0, 120) : null;
}

export async function discoverReels(env: Env, token: string, now: number): Promise<DiscoverResult> {
  const out: DiscoverResult = { added: [], queued: [] };
  const { result, media } = await listRecentMedia(env, token);
  if (result.outcome !== "ok") {
    log("warn", "discover.list_failed", { outcome: result.outcome, status: result.status, code: result.code });
    return out;
  }

  const reels = media.filter((m) => isReel(m) && (parseIgTime(m.timestamp) ?? now) > now - EXPIRE_AFTER_MS);
  if (reels.length === 0) return out;

  const { results } = await env.DB.prepare(
    `SELECT media_id, analysis_status FROM reels WHERE media_id IN (${reels.map(() => "?").join(",")})`,
  )
    .bind(...reels.map((m) => m.id))
    .all<Pick<ReelRow, "media_id" | "analysis_status">>();
  const known = new Map(results.map((r) => [r.media_id, r.analysis_status]));

  for (const m of reels) {
    if (!known.has(m.id) && (await addReel(env, m, now))) out.added.push(m.id);
    // Without a key the status stays empty, so a later run picks the Reel up.
    if (env.GEMINI_API_KEY && !known.get(m.id) && (await queueAnalysis(env, m.id, now, { onlyNew: true }))) out.queued.push(m.id);
  }
  log("info", "discover.done", { ...out });
  return out;
}

/** False when another run added it first. */
async function addReel(env: Env, m: IgMedia, now: number): Promise<boolean> {
  const c = mediaColumns(m);
  const { meta } = await env.DB.prepare(
    `INSERT INTO reels (media_id, title, keywords, dm_template, faq, script, script_source, public_reply_rate, enabled, created_at,
       permalink, caption, thumbnail_url, posted_at)
     VALUES (?, ?, '[]', '', NULL, ?, 'caption', 1, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(media_id) DO NOTHING`,
  )
    .bind(m.id, titleFrom(m.caption), captionScript(m.caption), now, c.permalink, c.caption, c.thumbnail_url, c.posted_at)
    .run();
  if (!meta.changes) return false;
  resetReelCache(); // before anything can fail: the webhook drops comments on Reels it doesn't know
  await notify(
    env,
    "discover.reel_added",
    `New Reel found: ${m.permalink ?? m.id}. Public replies are on; no DMs until you set a link (POST /admin/reels with media_id ${m.id}, keywords and dm_template).`,
    { media_id: m.id },
    "info",
  );
  return true;
}
