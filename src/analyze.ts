/**
 * Reel analysis jobs (docs/PRODUCT_PLAN.md, 5.2). The Reel's row holds the state:
 *
 *   queued → fetching → analyzing → ready
 *                                 → needs_input  we can't watch it; analysed from its caption meanwhile
 *                                 → failed       tries used up; POST /admin/reels/:id/analyze retries
 *
 * The video comes from the creator's own upload, or from media_url. Instagram
 * gives no media_url for Reels with licensed audio: then a script the Reel
 * already has is analysed, and without one the creator is asked for the video
 * or the script. We never collect a video from outside Instagram's API.
 *
 * A run claims the row and writes only while it still holds the claim, so a
 * duplicate message, a requeue or a new upload can't be overwritten by an
 * older run. Retries are new messages with a delay; the reconciler requeues
 * rows whose message or worker was lost.
 */
import { notify } from "./alerts";
import { analyze, captionScript, scriptFromAnalysis, type AnalysisSource, type ReelAnalysis } from "./analysis";
import { deleteFile, failure, openVideo, uploadVideo, waitForFile, type Failure, type GeminiFile } from "./gemini-files";
import { getMedia, getTokenRecord, parseIgTime, type IgMedia } from "./instagram";
import { log } from "./log";
import { HOUR_MS } from "./ratelimit";
import type { AnalysisStatus, AnalyzeMessage, Env, ReelRow } from "./types";

const MIN = 60_000;
/** Wait before each new try; then the Reel is `failed`. About 9 hours in all. */
export const RETRY_DELAYS_MS = [1 * MIN, 5 * MIN, 30 * MIN, 2 * HOUR_MS, 6 * HOUR_MS];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** A run takes a few minutes and is killed after 15: past this its worker died. */
export const RUN_LOST_AFTER_MS = 20 * MIN;
/** A queued Reel this long past due has lost its message. */
export const MESSAGE_LOST_AFTER_MS = 15 * MIN;
/** A message may arrive this much before the row says it is due. */
const EARLY_MS = 30_000;
const REQUEUE_MAX = 50;

/**
 * Put a Reel (back) in line from its first try. Returns false for an unknown
 * Reel, or with onlyNew for one that was queued before.
 */
export async function queueAnalysis(
  env: Env,
  mediaId: string,
  now: number,
  opts: { upload?: GeminiFile; onlyNew?: boolean } = {},
): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    `UPDATE reels SET analysis_status = 'queued', analysis_error = NULL, analysis_attempts = 0, analysis_next_at = ?,
       analysis_updated_at = ?, analysis_claim = NULL, analysis_upload = COALESCE(?, analysis_upload)
     WHERE media_id = ?${opts.onlyNew ? " AND analysis_status IS NULL" : ""}`,
  )
    .bind(now, now, opts.upload ? JSON.stringify(opts.upload) : null, mediaId)
    .run();
  if (!meta.changes) return false;
  await env.ANALYZE_Q.send({ media_id: mediaId }, { contentType: "json" });
  return true;
}

export async function handleAnalyze(batch: MessageBatch<AnalyzeMessage>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    await analyzeReel(env, msg.body.media_id);
    msg.ack();
  }
}

/** One try at one Reel. */
export async function analyzeReel(env: Env, mediaId: string, now = Date.now()): Promise<void> {
  if (!env.GEMINI_API_KEY) return log("warn", "analyze.no_gemini_key", { media_id: mediaId });
  const claim = crypto.randomUUID();
  const reel = await env.DB.prepare(
    `UPDATE reels SET analysis_status = 'fetching', analysis_claim = ?, analysis_attempts = analysis_attempts + 1, analysis_updated_at = ?
     WHERE media_id = ? AND analysis_status = 'queued' AND analysis_next_at <= ? RETURNING *`,
  )
    .bind(claim, now, mediaId, now + EARLY_MS)
    .first<ReelRow>();
  if (!reel) return log("info", "analyze.not_due", { media_id: mediaId });

  const run = new Run(env, env.GEMINI_API_KEY, reel, claim);
  try {
    await run.go();
  } catch (err) {
    await run.retryOrFail(failure("transient", `unexpected: ${String(err)}`));
  }
}

class Run {
  private caption: string | null;
  private permalink: string | null;

  constructor(
    private readonly env: Env,
    private readonly apiKey: string,
    private readonly reel: ReelRow,
    private readonly claim: string,
  ) {
    this.caption = reel.caption;
    this.permalink = reel.permalink;
  }

  async go(): Promise<void> {
    const upload = parseUpload(this.reel.analysis_upload);
    if (upload) {
      // A Reel added by hand has no caption yet; its CTA may be only there.
      if (!this.caption) await this.fetchMedia();
      return this.fromUpload(upload);
    }

    const media = await this.fetchMedia();
    if (!media.ok) return this.retryOrFail(media);
    if (!media.url) return this.withoutVideo("no_media_url");

    const video = await openVideo(media.url);
    if (!video.ok) return this.videoFailed(video);
    const up = await uploadVideo(this.apiKey, video.body, video.mime);
    if (!up.ok) return this.videoFailed(up);
    try {
      await this.watch(up.file);
    } finally {
      await deleteFile(this.apiKey, up.file.name);
    }
  }

  /** The creator's file stays at Gemini until a try is final, so a retry can use it again. */
  private async fromUpload(file: GeminiFile) {
    await this.watch(file);
    const row = await this.env.DB.prepare("SELECT analysis_upload FROM reels WHERE media_id = ?")
      .bind(this.reel.media_id)
      .first<Pick<ReelRow, "analysis_upload">>();
    if (parseUpload(row?.analysis_upload)?.name !== file.name) await deleteFile(this.apiKey, file.name);
  }

  private async watch(file: GeminiFile) {
    if (!(await this.write("analysis_status = 'analyzing'"))) return;
    const active = await waitForFile(this.apiKey, file);
    if (!active.ok) return this.videoFailed(active);
    const res = await this.ask({ file, caption: this.caption });
    if (!res.ok) return this.videoFailed(res);
    await this.finish("ready", res.analysis, null);
  }

  private videoFailed(f: Failure) {
    return f.kind === "unusable" ? this.withoutVideo(f.error) : this.retryOrFail(f);
  }

  /** No video to watch: analyse the script the Reel has, else its caption while the creator is asked. */
  private async withoutVideo(why: string) {
    const before = this.reel.analysis ? (JSON.parse(this.reel.analysis) as ReelAnalysis) : null;
    // Analysed again without a video: what we saw when there was one is better.
    if (before?.basis === "video") return this.finish("ready", before, null);
    const { script, script_source } = this.reel;
    const hasScript = Boolean(script?.trim()) && script_source !== null && !["caption", "caption_only"].includes(script_source);
    const text = hasScript ? withCaption(script!, this.caption) : captionScript(this.caption);
    const status = hasScript ? "ready" : "needs_input";
    if (!(await this.write("analysis_status = 'analyzing'"))) return;
    if (!text) return this.finish(status, null, why);
    const res = await this.ask({ basis: hasScript ? "script" : "caption", text });
    if (res.ok) return this.finish(status, res.analysis, hasScript ? null : why);
    // Asking the creator doesn't depend on reading the caption.
    if (!hasScript && (res.kind === "unusable" || this.lastTry)) return this.finish("needs_input", null, why);
    return this.retryOrFail(res);
  }

  private ask(source: AnalysisSource) {
    return analyze(this.apiKey, this.env.GEMINI_VIDEO_MODEL, source);
  }

  /** A fresh media_url (they expire), and the caption as it is now. */
  private async fetchMedia(): Promise<{ ok: true; url: string | null } | Failure> {
    const token = (await getTokenRecord(this.env))?.access_token;
    if (!token) return failure("transient", "no_access_token");
    const { result, media } = await getMedia(this.env, token, this.reel.media_id);
    if (!media) return failure("transient", `instagram_${result.outcome}:${result.code ?? result.status}`);
    this.caption = media.caption ?? null;
    this.permalink = media.permalink ?? this.permalink;
    const m = mediaColumns(media);
    await this.write("permalink = COALESCE(?, permalink), caption = ?, thumbnail_url = COALESCE(?, thumbnail_url), posted_at = COALESCE(?, posted_at)", m.permalink, m.caption, m.thumbnail_url, m.posted_at);
    return { ok: true, url: media.media_url ?? null };
  }

  private async finish(status: Extract<AnalysisStatus, "ready" | "needs_input">, analysis: ReelAnalysis | null, error: string | null) {
    if (!(await this.write("analysis_error = NULL"))) return;
    // The status goes last: if the worker dies before it, the whole run is repeated.
    if (analysis?.basis === "video") await this.saveScript(analysis);
    if (analysis) await saveDetectedCta(this.env, this.reel.media_id, analysis, Date.now());
    const saved = await this.write(
      "analysis_status = ?, analysis = ?, analysis_error = ?, analysis_upload = NULL, analysis_next_at = NULL, analysis_claim = NULL",
      status,
      analysis ? JSON.stringify(analysis) : null,
      error,
    );
    if (!saved) return;
    log("info", "analyze.done", { media_id: this.reel.media_id, status, basis: analysis?.basis, cta: analysis?.cta.type, error });
    if (status === "needs_input") {
      await notify(
        this.env,
        "analyze.needs_input",
        `We couldn't watch ${this.permalink ?? this.reel.media_id} (${error}); replies use its caption. Upload the video (POST /admin/reels/${this.reel.media_id}/video) or push its script: node scripts/push-script.mjs <script.md> ${this.reel.media_id}`,
        { media_id: this.reel.media_id, error },
        "info",
      );
    }
  }

  /** Public replies read the script. One you wrote yourself is never replaced. */
  private async saveScript(analysis: ReelAnalysis) {
    const script = scriptFromAnalysis(analysis, this.caption);
    if (!script) return;
    await this.env.DB.prepare(
      "UPDATE reels SET script = ?, script_source = 'video' WHERE media_id = ? AND (script_source IS NULL OR script_source <> 'manual')",
    )
      .bind(script, this.reel.media_id)
      .run();
  }

  private get lastTry() {
    return this.reel.analysis_attempts >= MAX_ATTEMPTS;
  }

  async retryOrFail(f: Failure) {
    const { media_id, analysis_attempts } = this.reel;
    log("warn", "analyze.try_failed", { media_id, attempt: analysis_attempts, error: f.error });
    if (this.lastTry) {
      // The upload stays: a manual retry within 48 h can still use it.
      if (!(await this.write("analysis_status = 'failed', analysis_error = ?, analysis_next_at = NULL, analysis_claim = NULL", f.error))) return;
      await notify(
        this.env,
        "analyze.failed",
        `Analysing ${this.permalink ?? media_id} failed ${analysis_attempts} times (${f.error}). Try again with POST /admin/reels/${media_id}/analyze.`,
        { media_id, error: f.error },
      );
      return;
    }
    const delay = RETRY_DELAYS_MS[analysis_attempts - 1];
    const queued = await this.write("analysis_status = 'queued', analysis_error = ?, analysis_next_at = ?, analysis_claim = NULL", f.error, Date.now() + delay);
    if (queued) await this.env.ANALYZE_Q.send({ media_id }, { contentType: "json", delaySeconds: delay / 1000 });
  }

  /** Update the row, if this run still owns it. A final write gives the claim up. */
  private async write(set: string, ...values: unknown[]): Promise<boolean> {
    const { meta } = await this.env.DB.prepare(`UPDATE reels SET ${set}, analysis_updated_at = ? WHERE media_id = ? AND analysis_claim = ?`)
      .bind(...values, Date.now(), this.reel.media_id, this.claim)
      .run();
    return meta.changes > 0;
  }
}

function withCaption(script: string, caption: string | null): string {
  const c = caption?.trim();
  return c && !script.includes(c) ? `${script}\n\nCaption: ${c}` : script;
}

function parseUpload(json: string | null | undefined): GeminiFile | null {
  return json ? (JSON.parse(json) as GeminiFile) : null;
}

/** The reels columns that mirror Instagram's fields. */
export function mediaColumns(m: IgMedia) {
  return {
    permalink: m.permalink ?? null,
    caption: m.caption ?? null,
    thumbnail_url: m.thumbnail_url ?? null,
    posted_at: parseIgTime(m.timestamp),
  };
}

/**
 * Keep the AI's draft CTA in step with the latest analysis: off, with no DM
 * text. A CTA the creator saved (edited, manual) is never touched.
 */
export async function saveDetectedCta(env: Env, mediaId: string, analysis: ReelAnalysis, now: number) {
  const { cta } = analysis;
  if (!cta.found || cta.type !== "comment_for_dm") {
    await env.DB.prepare("DELETE FROM ctas WHERE media_id = ? AND source = 'detected'").bind(mediaId).run();
    return;
  }
  const intent = cta.offer ? `People asking to get: ${cta.offer}` : "People asking for what the Reel offers";
  await env.DB.prepare(
    `INSERT INTO ctas (media_id, source, offer, intent, example_phrases, enabled, updated_at) VALUES (?, 'detected', ?, ?, ?, 0, ?)
     ON CONFLICT(media_id) DO UPDATE SET offer = excluded.offer, intent = excluded.intent,
       example_phrases = excluded.example_phrases, updated_at = excluded.updated_at
     WHERE ctas.source = 'detected'`,
  )
    .bind(mediaId, cta.offer || null, intent, JSON.stringify(cta.trigger_phrases), now)
    .run();
}

/** Every 15 min: Reels whose worker died mid-run, or whose message was lost. */
export async function requeueStaleAnalyses(env: Env, now: number): Promise<number> {
  if (!env.GEMINI_API_KEY) return 0;
  // A run that keeps killing its worker stops at the same number of tries.
  await env.DB.prepare(
    `UPDATE reels SET analysis_status = CASE WHEN analysis_attempts >= ? THEN 'failed' ELSE 'queued' END,
       analysis_error = 'worker_lost', analysis_claim = NULL, analysis_next_at = ?, analysis_updated_at = ?
     WHERE analysis_status IN ('fetching', 'analyzing') AND analysis_updated_at < ?`,
  )
    .bind(MAX_ATTEMPTS, now - MESSAGE_LOST_AFTER_MS - 1, now, now - RUN_LOST_AFTER_MS)
    .run();
  const { results } = await env.DB.prepare(
    `UPDATE reels SET analysis_next_at = ? WHERE media_id IN (
       SELECT media_id FROM reels WHERE analysis_status = 'queued' AND analysis_next_at < ? ORDER BY analysis_next_at LIMIT ?
     ) RETURNING media_id`,
  )
    .bind(now, now - MESSAGE_LOST_AFTER_MS, REQUEUE_MAX)
    .all<{ media_id: string }>();
  if (results.length) {
    await env.ANALYZE_Q.sendBatch(results.map((r) => ({ body: { media_id: r.media_id }, contentType: "json" as const })));
    log("info", "analyze.requeued", { count: results.length });
  }
  return results.length;
}
