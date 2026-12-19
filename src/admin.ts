/**
 * /admin/* endpoints (plan §10). Every request needs
 * `Authorization: Bearer <ADMIN_TOKEN>`.
 *
 *   GET  /admin/stats?hours=24
 *   GET  /admin/reels                    POST /admin/reels
 *   GET  /admin/reels/:media_id          one Reel with its analysis and call to action
 *   POST /admin/reels/:media_id/analyze  analyse it (again)
 *   POST /admin/reels/:media_id/video    the body is the video file (Content-Type: video/*)
 *   POST /admin/reels/:media_id/disable  POST /admin/reels/:media_id/enable
 *   GET  /admin/review                   POST /admin/review/:comment_id  {action: "dm" | "skip"}
 *   POST /admin/pause {reason?}          POST /admin/resume
 *   POST /admin/replay-dlq {limit?}      POST /admin/discard-dlq {limit?}
 *   POST /admin/sweep                    run the hourly sweep now (new Reels + missed comments)
 */
import { endKeptPause, isOwnAccount, loadAccount } from "./accounts";
import { queueAnalysis } from "./analyze";
import { EXPIRE_AFTER_MS } from "./consumer";
import { buildSummary, sweep } from "./cron";
import { dmRoom } from "./dm-text";
import { deleteFile, MAX_VIDEO_BYTES, uploadVideo, type GeminiFile } from "./gemini-files";
import { MAX_SCRIPT_CHARS } from "./generate";
import { MAX_THREAD_REPLIES_LIMIT } from "./thread";
import { PAUSED_KEY } from "./instagram";
import { log } from "./log";
import { dmBudgetLeft, HOUR_MS } from "./ratelimit";
import type { CommentMessage, CtaRow, Env, ReelRow, ReplyMessage } from "./types";
import { safeEqual, resetReelCache } from "./webhook";

const DLQ_BATCH_MAX = 100;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json" } });

export async function handleAdmin(request: Request, env: Env): Promise<Response> {
  if (!env.ADMIN_TOKEN) return json({ error: "ADMIN_TOKEN is not set" }, 503);
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  if (!token || !safeEqual(token, env.ADMIN_TOKEN)) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  // "/admin/reels/123/disable" → parts ["reels", "123", "disable"], route "POST /reels/:id/disable"
  const parts = url.pathname.replace(/\/+$/, "").split("/").slice(2).map(decodeURIComponent);
  const id = parts[1];
  const shape = (parts[0] === "reels" || parts[0] === "review") && parts.length > 1 ? [parts[0], ":id", ...parts.slice(2)] : parts;
  const route = `${request.method} /${shape.join("/")}`;

  try {
    switch (route) {
      case "GET /stats":
        return json(await stats(env, url));
      case "GET /reels":
        return json(await listReels(env));
      case "POST /reels":
        return json(await upsertReel(env, await body(request)));
      case "GET /reels/:id":
        return json(await showReel(env, id));
      case "POST /reels/:id/analyze":
        return json(await reanalyze(env, id), 202);
      case "POST /reels/:id/video":
        return json(await uploadReelVideo(env, id, request), 202);
      case "POST /reels/:id/disable":
        return json(await setReelEnabled(env, id, false));
      case "POST /reels/:id/enable":
        return json(await setReelEnabled(env, id, true));
      case "GET /review":
        return json(await listReview(env));
      case "POST /review/:id":
        return json(await decideReview(env, id, await body(request)));
      case "POST /pause":
        return json(await pause(env, await body(request)));
      case "POST /sweep": {
        const out = await sweep(env, Date.now());
        log("info", "admin.sweep", out);
        return json(out);
      }
      case "POST /resume":
        return json(await resume(env));
      case "POST /replay-dlq":
        return json(await replayDlq(env, await body(request)));
      case "POST /discard-dlq":
        return json(await discardDlq(env, await body(request)));
      default:
        return json({ error: "not found" }, 404);
    }
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    log("error", "admin.error", { route, error: String(err) });
    return json({ error: "internal error" }, 500);
  }
}

export async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, "body must be a JSON object");
}

// ---------- stats ----------

export async function stats(env: Env, url: URL) {
  const hours = Math.min(24 * 30, Math.max(1, Number(url.searchParams.get("hours")) || 24));
  const now = Date.now();
  const since = now - hours * HOUR_MS;
  const counts = async (col: "dm_status" | "reply_status" | "like_status") => {
    const { results } = await env.DB.prepare(
      `SELECT ${col} AS k, COUNT(*) AS n FROM comments WHERE updated_at > ? GROUP BY ${col} ORDER BY ${col}`,
    )
      .bind(since)
      .all<{ k: string; n: number }>();
    return Object.fromEntries(results.map((r) => [r.k, r.n]));
  };
  const dmsLastHour = await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE dm_sent_at > ?")
    .bind(now - HOUR_MS)
    .first<{ n: number }>();
  const dmsSent = await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE dm_sent_at > ?").bind(since).first<{ n: number }>();
  const deadByQueue = await env.DB.prepare(
    "SELECT queue, COUNT(*) AS n FROM dead_letters WHERE replayed_at IS NULL GROUP BY queue",
  ).all<{ queue: string; n: number }>();

  return {
    window_hours: hours,
    dm_status: await counts("dm_status"),
    reply_status: await counts("reply_status"),
    like_status: await counts("like_status"),
    dms_sent: dmsSent?.n ?? 0, // in the window; dm_status counts comments touched in it
    dms_last_hour: dmsLastHour?.n ?? 0,
    dm_budget_left: Math.max(0, await dmBudgetLeft(env, now)),
    dead_letters: Object.fromEntries(deadByQueue.results.map((r) => [r.queue, r.n])),
    dry_run: env.DRY_RUN !== "false",
    summary_24h: await buildSummary(env, now),
  };
}

// ---------- reels ----------

function reelOut(r: ReelRow) {
  return {
    media_id: r.media_id,
    title: r.title,
    keywords: safeParse(r.keywords, []),
    dm_template: r.dm_template,
    faq: r.faq ? safeParse(r.faq, r.faq) : null,
    script: r.script ?? null,
    script_source: r.script_source ?? null,
    dm_enabled: Boolean(r.dm_template?.trim()),
    public_reply_rate: r.public_reply_rate,
    max_thread_replies: r.max_thread_replies ?? null,
    enabled: Boolean(r.enabled),
    created_at: r.created_at,
    permalink: r.permalink ?? null,
    thumbnail_url: r.thumbnail_url ?? null,
    posted_at: r.posted_at ?? null,
    analysis_status: r.analysis_status ?? null,
    analysis_error: r.analysis_error ?? null,
  };
}

export function safeParse<T>(s: string, fallback: T): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

async function listReels(env: Env) {
  const { results } = await env.DB.prepare("SELECT * FROM reels ORDER BY created_at DESC").all<ReelRow>();
  return { reels: results.map(reelOut) };
}

async function findReel(env: Env, mediaId: string): Promise<ReelRow> {
  const row = await env.DB.prepare("SELECT * FROM reels WHERE media_id = ?").bind(mediaId).first<ReelRow>();
  if (!row) throw new HttpError(404, "no such Reel");
  return row;
}

async function showReel(env: Env, mediaId: string) {
  const r = await findReel(env, mediaId);
  const cta = await env.DB.prepare("SELECT * FROM ctas WHERE media_id = ?").bind(mediaId).first<CtaRow>();
  return {
    reel: { ...reelOut(r), caption: r.caption ?? null, analysis: r.analysis ? safeParse(r.analysis, null) : null },
    cta: cta && {
      ...cta,
      example_phrases: safeParse(cta.example_phrases, []),
      strict_keywords: safeParse(cta.strict_keywords, []),
      enabled: Boolean(cta.enabled),
    },
  };
}

// ---------- analysis ----------

function geminiKey(env: Env): string {
  if (!env.GEMINI_API_KEY) throw new HttpError(503, "GEMINI_API_KEY is not set");
  return env.GEMINI_API_KEY;
}

export async function reanalyze(env: Env, mediaId: string) {
  geminiKey(env);
  if (!(await queueAnalysis(env, mediaId, Date.now()))) throw new HttpError(404, "no such Reel");
  log("info", "admin.reel_reanalyze", { media_id: mediaId });
  return { media_id: mediaId, analysis_status: "queued" };
}

/** Delete the video the Reel was waiting on from Gemini, once the row no longer points to it. */
async function dropUpload(apiKey: string, before: ReelRow) {
  if (before.analysis_upload) await deleteFile(apiKey, (JSON.parse(before.analysis_upload) as GeminiFile).name);
}

/** The creator's own video, for a Reel we can't watch. Streamed to Gemini; we keep no copy. */
export async function uploadReelVideo(env: Env, mediaId: string, request: Request) {
  const apiKey = geminiKey(env);
  const before = await findReel(env, mediaId);
  const mime = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!/^video\/[\w.+-]+$/.test(mime)) throw new HttpError(415, "send the video file as the body, with its Content-Type (e.g. video/mp4)");
  const tooLarge = () => new HttpError(413, `the video must be at most ${MAX_VIDEO_BYTES / 1024 / 1024} MB`);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_VIDEO_BYTES) throw tooLarge();
  if (!request.body) throw new HttpError(400, "the video is empty");

  const up = await uploadVideo(apiKey, request.body as ReadableStream<Uint8Array>, mime);
  if (!up.ok) {
    if (up.error.startsWith("too_large")) throw tooLarge();
    if (up.error === "empty_video") throw new HttpError(400, "the video is empty");
    log("warn", "admin.video_upload_failed", { media_id: mediaId, error: up.error });
    throw new HttpError(502, "the upload failed; try again");
  }
  if (!(await queueAnalysis(env, mediaId, Date.now(), { upload: up.file }))) throw new HttpError(404, "no such Reel");
  await dropUpload(apiKey, before);
  log("info", "admin.video_uploaded", { media_id: mediaId });
  return { media_id: mediaId, analysis_status: "queued" };
}

/**
 * Add a Reel or update one. Required for a new Reel: media_id, keywords,
 * dm_template. On update, fields left out keep their current values.
 */
async function upsertReel(env: Env, b: Record<string, unknown>) {
  const mediaId = b.media_id;
  if (typeof mediaId !== "string" || !/^[\w-]{1,64}$/.test(mediaId)) {
    throw new HttpError(400, "media_id is required (the Reel's Instagram media ID)");
  }
  const existing = await env.DB.prepare("SELECT * FROM reels WHERE media_id = ?").bind(mediaId).first<ReelRow>();

  let keywords: string | undefined;
  if (b.keywords !== undefined) {
    if (!Array.isArray(b.keywords) || !b.keywords.every((k) => typeof k === "string" && k.trim())) {
      throw new HttpError(400, "keywords must be an array of non-empty strings");
    }
    keywords = JSON.stringify(b.keywords.map((k: string) => k.trim()));
  }
  let dmTemplate: string | undefined;
  if (b.dm_template !== undefined) {
    if (typeof b.dm_template !== "string" || !b.dm_template.trim()) throw new HttpError(400, "dm_template must be a non-empty string");
    dmTemplate = b.dm_template.trim();
    const room = dmRoom((await loadAccount(env, existing?.ig_user_id))?.dmFooter ?? true);
    if (dmTemplate.length > room) throw new HttpError(400, `dm_template must be at most ${room} characters (it has ${dmTemplate.length})`);
  }
  let faq: string | null | undefined;
  if (b.faq !== undefined) {
    faq = b.faq === null ? null : typeof b.faq === "string" ? b.faq : JSON.stringify(b.faq);
  }
  let script: string | null | undefined;
  if (b.script !== undefined) {
    if (b.script !== null && typeof b.script !== "string") throw new HttpError(400, "script must be a string or null");
    const t = typeof b.script === "string" ? b.script.trim() : "";
    if (t.length > MAX_SCRIPT_CHARS) {
      throw new HttpError(400, `script must be at most ${MAX_SCRIPT_CHARS} characters (got ${t.length}); send a summary instead`);
    }
    script = t || null;
  }
  let rate: number | undefined;
  if (b.public_reply_rate !== undefined) {
    if (typeof b.public_reply_rate !== "number" || b.public_reply_rate < 0 || b.public_reply_rate > 1) {
      throw new HttpError(400, "public_reply_rate must be a number from 0 to 1");
    }
    rate = b.public_reply_rate;
  }
  const maxThread = parseMaxThreadReplies(b.max_thread_replies);
  if (b.title !== undefined && b.title !== null && typeof b.title !== "string") throw new HttpError(400, "title must be a string");
  if (b.enabled !== undefined && typeof b.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");

  if (!existing && (keywords === undefined || dmTemplate === undefined)) {
    throw new HttpError(400, "a new Reel needs keywords and dm_template");
  }

  const row = {
    title: b.title !== undefined ? (b.title as string | null) : (existing?.title ?? null),
    keywords: keywords ?? existing!.keywords,
    dm_template: dmTemplate ?? existing!.dm_template,
    faq: faq !== undefined ? faq : (existing?.faq ?? null),
    script: script !== undefined ? script : (existing?.script ?? null),
    script_source: script !== undefined ? (script ? "manual" : null) : (existing?.script_source ?? null),
    public_reply_rate: rate ?? existing?.public_reply_rate ?? 1,
    max_thread_replies: maxThread ?? null,
    enabled: b.enabled !== undefined ? (b.enabled ? 1 : 0) : (existing?.enabled ?? 1),
  };
  const saved = await env.DB.prepare(
    `INSERT INTO reels (media_id, title, keywords, dm_template, faq, script, script_source, public_reply_rate, max_thread_replies, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(media_id) DO UPDATE SET
       title = excluded.title, keywords = excluded.keywords, dm_template = excluded.dm_template,
       faq = excluded.faq, public_reply_rate = excluded.public_reply_rate,
       enabled = excluded.enabled,
       -- Like script: a request without "max_thread_replies" keeps the row's current value; null resets it.
       max_thread_replies = CASE WHEN ? = 1 THEN excluded.max_thread_replies ELSE reels.max_thread_replies END,
       -- A request without "script" keeps whatever is in the row now, not what was read above
       -- (discovery or another upload may have written it since).
       script = CASE WHEN ? = 1 THEN excluded.script ELSE reels.script END,
       script_source = CASE WHEN ? = 1 THEN excluded.script_source ELSE reels.script_source END
     RETURNING *`,
  )
    .bind(mediaId, row.title, row.keywords, row.dm_template, row.faq, row.script, row.script_source, row.public_reply_rate, row.max_thread_replies, row.enabled, Date.now(), maxThread !== undefined ? 1 : 0, script !== undefined ? 1 : 0, script !== undefined ? 1 : 0)
    .first<ReelRow>();
  resetReelCache();
  log("info", "admin.reel_saved", { media_id: mediaId, created: !existing });
  if (script && (await analyseGivenScript(env, saved!))) Object.assign(saved!, { analysis_status: "queued", analysis_error: null });
  return { created: !existing, reel: reelOut(saved!) };
}

/** A script saved now would start an analysis. */
export const waitsForScript = (env: Env, reel: ReelRow) =>
  Boolean(env.GEMINI_API_KEY) && (reel.analysis_status === "needs_input" || reel.analysis_status === "failed");

/**
 * The script we asked for: analyse it instead of a video that didn't work, so
 * the Reel leaves needs_input (or failed). False when we weren't waiting for one.
 */
export async function analyseGivenScript(env: Env, reel: ReelRow): Promise<boolean> {
  if (!waitsForScript(env, reel) || !env.GEMINI_API_KEY || !(await queueAnalysis(env, reel.media_id, Date.now(), { upload: null }))) return false;
  await dropUpload(env.GEMINI_API_KEY, reel);
  return true;
}

/** max_thread_replies: undefined = not sent, null = back to the default, else 1–MAX_THREAD_REPLIES_LIMIT. */
export function parseMaxThreadReplies(n: unknown): number | null | undefined {
  if (n === undefined || n === null) return n;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_THREAD_REPLIES_LIMIT) {
    throw new HttpError(400, `max_thread_replies must be a whole number from 1 to ${MAX_THREAD_REPLIES_LIMIT}, or null for the default`);
  }
  return n;
}

async function setReelEnabled(env: Env, mediaId: string, enabled: boolean) {
  const saved = await env.DB.prepare("UPDATE reels SET enabled = ? WHERE media_id = ? RETURNING *")
    .bind(enabled ? 1 : 0, mediaId)
    .first<ReelRow>();
  if (!saved) throw new HttpError(404, "no such Reel");
  resetReelCache();
  log("info", enabled ? "admin.reel_enabled" : "admin.reel_disabled", { media_id: mediaId });
  return { reel: reelOut(saved) };
}

// ---------- review ----------

async function listReview(env: Env) {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT c.comment_id, c.media_id, r.title AS reel_title, c.username, c.text, c.label_source, c.confidence, c.commented_at
     FROM comments c LEFT JOIN reels r ON r.media_id = c.media_id
     WHERE c.dm_status = 'review' AND c.commented_at > ?
     ORDER BY c.commented_at ASC LIMIT 100`,
  )
    .bind(now - EXPIRE_AFTER_MS)
    .all<Record<string, unknown> & { commented_at: number }>();
  return {
    review: results.map((r) => ({
      ...r,
      hours_left_to_dm: Math.max(0, Math.floor((r.commented_at + EXPIRE_AFTER_MS - now) / HOUR_MS)),
    })),
  };
}

/**
 * Approve ("dm") or reject ("skip") a comment waiting in review. An approved
 * comment goes back on the queue and through the normal DM path (budget,
 * one DM per user, pause, dry run), skipping classification. Not while the
 * Reel or its DM is off: the consumer would skip the comment for good.
 */
export async function decideReview(env: Env, commentId: string, b: Record<string, unknown>) {
  const action = b.action;
  if (action !== "dm" && action !== "skip") throw new HttpError(400, 'action must be "dm" or "skip"');
  const now = Date.now();

  if (action === "skip") {
    const row = await env.DB.prepare(
      `UPDATE comments SET dm_status = 'skipped', reply_status = 'skipped', last_error = 'review:skip', updated_at = ?
       WHERE comment_id = ? AND dm_status = 'review' RETURNING comment_id`,
    )
      .bind(now, commentId)
      .first();
    if (!row) throw new HttpError(409, "comment is not waiting for review");
    log("info", "admin.review_skip", { comment_id: commentId });
    return { comment_id: commentId, dm_status: "skipped" };
  }

  const row = await env.DB.prepare(
    `UPDATE comments SET dm_status = 'pending', label = 'wants_link', label_source = 'manual', confidence = 1,
       last_error = 'review:approved', updated_at = ?
     WHERE comment_id = ? AND dm_status = 'review' AND commented_at > ?
       AND EXISTS (SELECT 1 FROM reels r WHERE r.media_id = comments.media_id AND r.enabled = 1 AND TRIM(r.dm_template) <> '')
     RETURNING comment_id, media_id, user_id, username, text, commented_at,
       (SELECT ig_user_id FROM reels WHERE reels.media_id = comments.media_id) AS owner`,
  )
    .bind(now, commentId, now - EXPIRE_AFTER_MS)
    .first<{ comment_id: string; media_id: string; user_id: string; username: string | null; text: string | null; commented_at: number; owner: string | null }>();
  if (!row) throw new HttpError(409, "This comment can't get a DM now: it was already decided, is too old, or its Reel's DM or automation is off.");
  const msg: CommentMessage = {
    comment_id: row.comment_id,
    media_id: row.media_id,
    user_id: row.user_id,
    username: row.username,
    text: row.text,
    ts: row.commented_at,
    ...(row.owner && !isOwnAccount(env, row.owner) ? { account_id: row.owner } : {}),
  };
  // The approval is saved: if the queue is down, the reconciler queues the comment.
  const queued = await env.COMMENTS_Q.send(msg, { contentType: "json" }).then(
    () => true,
    (err) => (log("error", "admin.review_queue_failed", { comment_id: commentId, error: String(err) }), false),
  );
  log("info", "admin.review_dm", { comment_id: commentId, queued });
  return { comment_id: commentId, dm_status: "pending", queued };
}

// ---------- kill switch ----------

export async function pause(env: Env, b: Record<string, unknown>) {
  const reason = typeof b.reason === "string" && b.reason.trim() ? b.reason.trim().slice(0, 200) : "manual";
  const value = { reason: `admin:${reason}`, at: Date.now() };
  await env.TOKENS.put(PAUSED_KEY, JSON.stringify(value));
  log("warn", "admin.paused", value);
  return { paused: value };
}

export async function resume(env: Env) {
  const was = await env.TOKENS.get(PAUSED_KEY);
  await env.TOKENS.delete(PAUSED_KEY);
  await endKeptPause(env);
  log("warn", "admin.resumed", { was });
  return { resumed: true, was: was ? safeParse(was, was) : null };
}

// ---------- dead letters ----------

function dlqLimit(b: Record<string, unknown>) {
  const n = b.limit === undefined ? DLQ_BATCH_MAX : Number(b.limit);
  if (!Number.isInteger(n) || n < 1 || n > DLQ_BATCH_MAX) throw new HttpError(400, `limit must be 1–${DLQ_BATCH_MAX}`);
  return n;
}

async function openDeadLetters(env: Env, limit: number) {
  const { results } = await env.DB.prepare(
    "SELECT id, queue, body FROM dead_letters WHERE replayed_at IS NULL ORDER BY received_at ASC LIMIT ?",
  )
    .bind(limit)
    .all<{ id: number; queue: string; body: string }>();
  return results;
}

/**
 * Put dead messages back on their original queue. Safe to repeat: the
 * consumers drop comments that are already finished and replies that aren't
 * `queued` any more.
 */
export async function replayDlq(env: Env, b: Record<string, unknown>) {
  const rows = await openDeadLetters(env, dlqLimit(b));
  const comments: CommentMessage[] = [];
  const replies: ReplyMessage[] = [];
  const unknown: number[] = [];
  for (const r of rows) {
    const msg = safeParse(r.body, null);
    if (r.queue === "comments-dlq" && msg) comments.push(msg as CommentMessage);
    else if (r.queue === "replies-dlq" && msg) replies.push(msg as ReplyMessage);
    else unknown.push(r.id);
  }
  if (comments.length) await env.COMMENTS_Q.sendBatch(comments.map((body) => ({ body, contentType: "json" })));
  if (replies.length) await env.REPLIES_Q.sendBatch(replies.map((body) => ({ body, contentType: "json" })));

  const done = rows.filter((r) => !unknown.includes(r.id));
  if (done.length) {
    const now = Date.now();
    await env.DB.batch(done.map((r) => env.DB.prepare("UPDATE dead_letters SET replayed_at = ? WHERE id = ?").bind(now, r.id)));
  }
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE replayed_at IS NULL").first<{ n: number }>();
  log("info", "admin.replay_dlq", { comments: comments.length, replies: replies.length, unreadable: unknown.length });
  return { replayed: { comments: comments.length, replies: replies.length }, unreadable: unknown, remaining: left?.n ?? 0 };
}

/** Drop dead messages without replaying them (their D1 rows are untouched). */
async function discardDlq(env: Env, b: Record<string, unknown>) {
  const rows = await openDeadLetters(env, dlqLimit(b));
  if (rows.length) {
    await env.DB.batch(rows.map((r) => env.DB.prepare("DELETE FROM dead_letters WHERE id = ?").bind(r.id)));
  }
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE replayed_at IS NULL").first<{ n: number }>();
  log("info", "admin.discard_dlq", { discarded: rows.length });
  return { discarded: rows.length, remaining: left?.n ?? 0 };
}
