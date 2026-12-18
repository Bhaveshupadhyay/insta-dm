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
 * or the script. With REEL_FALLBACKS_ENABLED (off by default, our own account
 * only) our downloader and then Supadata are tried before asking; otherwise we
 * never collect anything from outside Instagram's API.
 *
 * A run claims the row and writes only while it still holds the claim, and
 * saves its results in one transaction, so a duplicate message, a requeue or a
 * new upload can't be overwritten by an older run. Retries are new messages with a delay; the reconciler requeues
 * rows whose message or worker was lost.
 */
import { notify } from "./alerts";
import { analyze, captionScript, scriptFromAnalysis, type AnalysisSource, type ReelAnalysis } from "./analysis";
import { deleteFile, failure, openVideo, uploadVideo, waitForFile, type Failure, type GeminiFile } from "./gemini-files";
import { getMedia, getTokenRecord, parseIgTime, type IgMedia } from "./instagram";
import { downloaderOn, fetchFromDownloader, isSetupError } from "./downloader";
import { log } from "./log";
import { HOUR_MS } from "./ratelimit";
import { supadataScript } from "./supadata";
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
 * Reel, or with onlyNew for one that was queued before. An uploaded video is
 * kept for the next try unless upload is a new one, or null to drop it.
 */
export async function queueAnalysis(
  env: Env,
  mediaId: string,
  now: number,
  opts: { upload?: GeminiFile | null; onlyNew?: boolean } = {},
): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    `UPDATE reels SET analysis_status = 'queued', analysis_error = NULL, analysis_attempts = 0, analysis_next_at = ?,
       analysis_updated_at = ?, analysis_claim = NULL, analysis_upload = CASE WHEN ? = 1 THEN analysis_upload ELSE ? END
     WHERE media_id = ?${opts.onlyNew ? " AND analysis_status IS NULL" : ""}`,
  )
    .bind(now, now, opts.upload === undefined ? 1 : 0, opts.upload ? JSON.stringify(opts.upload) : null, mediaId)
    .run();
  if (!meta.changes) return false;
  try {
    await env.ANALYZE_Q.send({ media_id: mediaId }, { contentType: "json" });
  } catch (err) {
    // The row says queued, so the reconciler sends it again.
    log("error", "analyze.send_failed", { media_id: mediaId, error: String(err) });
  }
  return true;
}

export async function handleAnalyze(batch: MessageBatch<AnalyzeMessage>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    await analyzeReel(env, msg.body.media_id);
    msg.ack();
  }
}

/** Off unless the setting itself says "true": having the keys is not enough. */
export function fallbacksOn(env: Env): boolean {
  return env.REEL_FALLBACKS_ENABLED === "true";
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
  /** Instagram told us the caption in this run, so an empty one really is empty. */
  private captionRead = false;
  /** Why the fallbacks failed, once Supadata's answer was final: retries carry it on and don't ask (and pay) again. */
  private settled: string | null;
  private permalink: string | null;

  constructor(
    private readonly env: Env,
    private readonly apiKey: string,
    private readonly reel: ReelRow,
    private readonly claim: string,
  ) {
    this.caption = reel.caption;
    this.permalink = reel.permalink;
    this.settled = reel.analysis_error?.match(SETTLED)?.[0] ?? null;
  }

  async go(): Promise<void> {
    const upload = parseUpload(this.reel.analysis_upload);
    if (upload) {
      // A Reel added by hand has no caption yet; its CTA may be only there.
      if (!this.caption) await this.fetchMedia();
      return this.fromUpload(upload);
    }

    const media = await this.fetchMedia();
    if (!media.ok) return this.videoFailed(media);
    if (!media.url) return this.useFallbacks ? this.fromFallbacks() : this.withoutVideo("no_media_url");

    const video = await openVideo(media.url);
    if (!video.ok) return this.videoFailed(video);
    return this.fromVideo(video);
  }

  private async fromVideo(video: { body: ReadableStream<Uint8Array>; mime: string }) {
    const up = await uploadVideo(this.apiKey, video.body, video.mime);
    if (!up.ok) return this.videoFailed(up);
    try {
      await this.watch(up.file);
    } finally {
      await deleteFile(this.apiKey, up.file.name);
    }
  }

  /** Not for a Reel that already has a script, yours above all, or an analysis made from its video. */
  private get useFallbacks() {
    return fallbacksOn(this.env) && Boolean(this.permalink) && !storedScript(this.reel) && !watchedBefore(this.reel);
  }

  /** Instagram gave no video: our downloader, then Supadata, then ask the creator. */
  private async fromFallbacks() {
    if (this.settled) return this.withoutVideo(this.settled);
    const url = this.permalink!;
    const errors = ["no_media_url"];
    let temporary = false;
    if (downloaderOn(this.env)) {
      const video = await fetchFromDownloader(this.env, url);
      if (video.ok) return this.fromVideo(video);
      await this.downloaderFailed(video);
      errors.push(`downloader_${video.error}`);
      temporary = video.retryable || isSetupError(video.error);
    }
    if (this.env.SUPADATA_API_KEY) {
      // Supadata costs credits: not for a run that was replaced meanwhile.
      if (!(await this.write("analysis_status = 'fetching'"))) return;
      const res = await supadataScript(this.env.SUPADATA_API_KEY, url, this.caption);
      if (res.ok) return this.fromTranscript(res.script);
      log("warn", "analyze.supadata_failed", { media_id: this.reel.media_id, error: res.error, final: res.final });
      errors.push(res.error);
      temporary = !res.final;
      if (res.final) {
        errors.push(FINAL);
        this.settled = errors.join("; ");
        await this.write("analysis_error = ?", this.settled); // now, in case this worker dies
      }
    }
    const why = errors.join("; ");
    return temporary && !this.lastTry ? this.retryOrFail(failure("transient", why)) : this.withoutVideo(why);
  }

  /** Saved before it is analysed, so a retry finds it and doesn't pay for it again. */
  private async fromTranscript(script: string) {
    if (!(await this.write("analysis_status = 'analyzing'"))) return;
    await this.env.DB.prepare(
      `UPDATE reels SET script = ?, script_source = 'transcript' WHERE media_id = ? AND analysis_claim = ? AND ${REPLACEABLE.caption}`,
    )
      .bind(script, this.reel.media_id, this.claim)
      .run();
    return this.fromScript(script);
  }

  private async downloaderFailed({ error, retryable }: { error: string; retryable: boolean }) {
    const { media_id } = this.reel;
    log("warn", "analyze.downloader_failed", { media_id, error, retryable });
    const alert = isSetupError(error)
      ? [
          "downloader.misconfigured",
          `The video downloader refused us (${error}): check DOWNLOADER_URL and DOWNLOADER_TOKEN (the same value as DOWNLOADER_TOKEN in the downloader's .env).`,
        ]
      : error === "login_required"
        ? [
            "downloader.login_required",
            "The video downloader needs a fresh Instagram login: export the spare account's cookies to secrets/cookies.txt on the VPS.",
          ]
        : null;
    if (alert) await notify(this.env, alert[0], alert[1], { media_id, error }, { level: "error", cooldownS: 24 * 60 * 60 });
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
    // Your own script says what the Reel is about: no need to wait for the video.
    const useScript = this.reel.script_source === "manual" && !this.reel.analysis_upload;
    return f.kind === "unusable" || useScript ? this.withoutVideo(f.error) : this.retryOrFail(f);
  }

  /** No video to watch: analyse the script the Reel has, else its caption while the creator is asked. */
  private async withoutVideo(why: string) {
    // Analysed again without a video: what we saw when there was one is better.
    const before = watchedBefore(this.reel);
    if (before) return this.finish("ready", before, null);
    if (!(await this.write("analysis_status = 'analyzing'"))) return;
    const script = storedScript(this.reel);
    return script ? this.fromScript(script) : this.fromCaption(why);
  }

  private async fromScript(script: string) {
    const res = await this.ask({ basis: "script", text: withCaption(script, this.caption) });
    return res.ok ? this.finish("ready", res.analysis, null) : this.retryOrFail(res);
  }

  private async fromCaption(why: string) {
    const text = captionScript(this.caption);
    if (!text) return this.finish("needs_input", null, why);
    const res = await this.ask({ basis: "caption", text });
    if (res.ok) return this.finish("needs_input", res.analysis, why);
    // Asking the creator doesn't depend on reading the caption.
    if (res.kind === "unusable" || this.lastTry) return this.finish("needs_input", null, why);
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
    this.captionRead = true;
    this.permalink = media.permalink ?? this.permalink;
    const m = mediaColumns(media);
    await this.write("permalink = COALESCE(?, permalink), caption = ?, thumbnail_url = COALESCE(?, thumbnail_url), posted_at = COALESCE(?, posted_at)", m.permalink, m.caption, m.thumbnail_url, m.posted_at);
    return { ok: true, url: media.media_url ?? null };
  }

  private async finish(status: Extract<AnalysisStatus, "ready" | "needs_input">, analysis: ReelAnalysis | null, error: string | null) {
    if (!(await this.save(status, analysis, error))) return;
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

  /**
   * The analysis, the script and the CTA draft, all or nothing. The first
   * statement locks the row, so a requeue waits; if this run lost its claim
   * before that, none of them matches. The last one gives the claim up.
   */
  private async save(status: AnalysisStatus, analysis: ReelAnalysis | null, error: string | null): Promise<boolean> {
    const { media_id } = this.reel;
    const now = Date.now();
    const script = this.newScript(analysis);
    const captionGone = this.captionRead && !this.caption?.trim();
    const db = this.env.DB;
    const [saved] = await db.batch([
      db
        .prepare(
          `UPDATE reels SET analysis_status = ?, analysis = ?, analysis_error = ?, analysis_upload = NULL, analysis_next_at = NULL,
             analysis_updated_at = ? WHERE media_id = ? AND analysis_claim = ?`,
        )
        .bind(status, analysis ? JSON.stringify(analysis) : null, error, now, media_id, this.claim),
      ...(script
        ? [
            db
              .prepare(`UPDATE reels SET script = ?, script_source = ? WHERE media_id = ? AND analysis_claim = ? AND ${REPLACEABLE[script.source]}`)
              .bind(script.text, script.source, media_id, this.claim),
          ]
        : []),
      ...(captionGone
        ? [
            db
              .prepare(
                `UPDATE reels SET script = NULL, script_source = NULL
                 WHERE media_id = ? AND analysis_claim = ? AND script_source IN ('caption', 'caption_only')`,
              )
              .bind(media_id, this.claim),
          ]
        : []),
      detectedCta(db, media_id, this.claim, analysis, now),
      db.prepare("UPDATE reels SET analysis_claim = NULL WHERE media_id = ? AND analysis_claim = ?").bind(media_id, this.claim),
    ]);
    return saved.meta.changes > 0;
  }

  /** What public replies will read: the video's script, else the caption. */
  private newScript(analysis: ReelAnalysis | null): { text: string; source: keyof typeof REPLACEABLE } | null {
    const source = analysis?.basis === "video" ? "video" : "caption";
    const text = analysis?.basis === "video" ? scriptFromAnalysis(analysis, this.caption) : captionScript(this.caption);
    return text ? { text, source } : null;
  }

  private get lastTry() {
    return this.reel.analysis_attempts >= MAX_ATTEMPTS;
  }

  async retryOrFail(f: Failure) {
    const { media_id, analysis_attempts } = this.reel;
    const error = this.settled ? `${this.settled}; ${f.error}` : f.error;
    log("warn", "analyze.try_failed", { media_id, attempt: analysis_attempts, error });
    if (this.lastTry) {
      // The upload stays: a manual retry within 48 h can still use it.
      if (!(await this.write("analysis_status = 'failed', analysis_error = ?, analysis_next_at = NULL, analysis_claim = NULL", error))) return;
      await alertFailed(this.env, media_id, this.permalink ?? media_id, analysis_attempts, error);
      return;
    }
    const delay = RETRY_DELAYS_MS[analysis_attempts - 1];
    const queued = await this.write("analysis_status = 'queued', analysis_error = ?, analysis_next_at = ?, analysis_claim = NULL", error, Date.now() + delay);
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

/** Marks, in analysis_error, that Supadata's answer for this Reel won't change. */
const FINAL = "supadata_final";
const SETTLED = new RegExp(`^.*?${FINAL}`, "s");

/** Which scripts each kind may replace. Never one you wrote yourself. */
const REPLACEABLE = {
  video: "(script_source IS NULL OR script_source <> 'manual')",
  caption: "(script_source IS NULL OR script_source IN ('caption', 'caption_only'))",
};

/** The Reel's analysis, when it was made from the video. */
function watchedBefore({ analysis }: ReelRow): ReelAnalysis | null {
  const before = analysis ? (JSON.parse(analysis) as ReelAnalysis) : null;
  return before?.basis === "video" ? before : null;
}

/** The Reel's script, when it is more than its caption. */
function storedScript({ script, script_source }: ReelRow): string | null {
  const captionOnly = script_source === null || script_source === "caption" || script_source === "caption_only";
  return captionOnly ? null : script?.trim() || null;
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
 * Keeps the AI's draft CTA in step with the latest analysis: off, with no DM
 * text, and gone when there is no such CTA. One the creator saved (edited,
 * manual) is never touched. Does nothing once the run has lost its claim.
 */
function detectedCta(db: D1Database, mediaId: string, claim: string, analysis: ReelAnalysis | null, now: number): D1PreparedStatement {
  const cta = analysis?.cta;
  if (!cta?.found || cta.type !== "comment_for_dm") {
    return db
      .prepare(
        `DELETE FROM ctas WHERE media_id = ? AND source = 'detected'
           AND EXISTS (SELECT 1 FROM reels WHERE media_id = ? AND analysis_claim = ?)`,
      )
      .bind(mediaId, mediaId, claim);
  }
  const intent = cta.offer ? `People asking to get: ${cta.offer}` : "People asking for what the Reel offers";
  return db
    .prepare(
      `INSERT INTO ctas (media_id, source, offer, intent, example_phrases, enabled, updated_at)
       SELECT media_id, 'detected', CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), 0, CAST(? AS BIGINT)
       FROM reels WHERE media_id = ? AND analysis_claim = ?
       ON CONFLICT(media_id) DO UPDATE SET offer = excluded.offer, intent = excluded.intent,
         example_phrases = excluded.example_phrases, updated_at = excluded.updated_at
       WHERE ctas.source = 'detected'`,
    )
    .bind(cta.offer || null, intent, JSON.stringify(cta.trigger_phrases), now, mediaId, claim);
}

function alertFailed(env: Env, mediaId: string, name: string, attempts: number, error: string) {
  return notify(
    env,
    "analyze.failed",
    `Analysing ${name} failed ${attempts} times (${error}). Try again with POST /admin/reels/${mediaId}/analyze.`,
    { media_id: mediaId, error },
  );
}

/** Every 15 min: Reels whose worker died mid-run, or whose message was lost. */
export async function requeueStaleAnalyses(env: Env, now: number): Promise<number> {
  if (!env.GEMINI_API_KEY) return 0;
  // A run that keeps killing its worker stops at the same number of tries.
  const { results: lost } = await env.DB.prepare(
    `UPDATE reels SET analysis_status = CASE WHEN analysis_attempts >= ? THEN 'failed' ELSE 'queued' END,
       analysis_error = CASE WHEN analysis_error LIKE '%${FINAL}%' THEN analysis_error || '; worker_lost' ELSE 'worker_lost' END, analysis_claim = NULL, analysis_next_at = ?, analysis_updated_at = ?
     WHERE analysis_status IN ('fetching', 'analyzing') AND analysis_updated_at < ?
     RETURNING media_id, permalink, analysis_status, analysis_attempts`,
  )
    .bind(MAX_ATTEMPTS, now - MESSAGE_LOST_AFTER_MS - 1, now, now - RUN_LOST_AFTER_MS)
    .all<Pick<ReelRow, "media_id" | "permalink" | "analysis_status" | "analysis_attempts">>();
  for (const r of lost) {
    if (r.analysis_status === "failed") await alertFailed(env, r.media_id, r.permalink ?? r.media_id, r.analysis_attempts, "worker_lost");
  }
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
