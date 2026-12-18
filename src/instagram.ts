import type { Env } from "./types";

/** KV keys */
export const TOKEN_KEY = "ig_token";
export const PAUSED_KEY = "paused";

const IG_TIMEOUT_MS = 10_000;

/**
 * What to do about an Instagram response (section 9 of the plan):
 * - ok:            sent
 * - already_sent:  Meta says this comment already got a private reply → treat as sent
 * - rate_limited:  back to pending, retry in 5–15 min
 * - transient:     5xx / timeout / network → back to pending, exponential backoff
 * - auth:          token invalid/expired (190) → pause that account
 * - permission:    10 / 200-series → pause that account (setup problem)
 * - spam_blocked:  Meta flagged the action as spam / temporarily blocked → slow down
 * - permanent:     comment deleted, user unavailable, bad recipient → failed
 */
export type IgOutcome =
  | "ok"
  | "already_sent"
  | "rate_limited"
  | "spam_blocked"
  | "transient"
  | "auth"
  | "permission"
  | "permanent";

export interface IgResult {
  outcome: IgOutcome;
  status: number;
  code?: number;
  subcode?: number;
  message?: string;
  /** Highest percentage across Meta's usage headers, if any were sent. */
  usagePct?: number;
  /** Full error body, for the logs. */
  body?: string;
}

interface IgErrorBody {
  error?: { message?: string; type?: string; code?: number; error_subcode?: number };
}

export function classifyIgError(
  status: number,
  code: number | undefined,
  subcode: number | undefined,
  message: string,
): IgOutcome {
  // Wording to confirm once we see Meta's real response (plan section 15, item 7).
  if (/already/i.test(message) && /(repl|respond|sent)/i.test(message)) return "already_sent";
  // Codes to confirm against real responses (plan §9 and §15).
  if (code === 20 || code === 368 || /\bspam\b|temporarily blocked/i.test(message)) return "spam_blocked";
  if (code === 4 || code === 17 || code === 32 || code === 613) return "rate_limited";
  if (code === 190) return "auth";
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299)) return "permission";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "transient";
  if (code === 1 || code === 2) return "transient"; // "unknown error" / "service unavailable"
  return "permanent";
}

/** Max percentage found in X-App-Usage / X-Business-Use-Case-Usage headers. */
export function parseUsagePct(headers: Headers): number | undefined {
  let max: number | undefined;
  const take = (obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === "number" && k !== "estimated_time_to_regain_access") max = Math.max(max ?? 0, v);
      else if (v && typeof v === "object") take(v);
    }
  };
  for (const name of ["x-app-usage", "x-business-use-case-usage"]) {
    const h = headers.get(name);
    if (!h) continue;
    try {
      take(JSON.parse(h));
    } catch {
      // ignore malformed header
    }
  }
  return max;
}

export interface TokenRecord {
  access_token: string;
  /** ms since epoch; unknown for a token pasted in by hand */
  expires_at?: number;
  refreshed_at?: number;
}

/** The access token lives in KV, so the Worker can refresh it itself. */
export async function getTokenRecord(env: Env): Promise<TokenRecord | null> {
  const raw = await env.TOKENS.get(TOKEN_KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TokenRecord>;
    return v.access_token ? (v as TokenRecord) : null;
  } catch {
    return { access_token: raw }; // allow a bare token string
  }
}

export async function getAccessToken(env: Env): Promise<string | null> {
  return (await getTokenRecord(env))?.access_token ?? null;
}

/**
 * Base URL for the Graph API. Apps on Instagram Login use graph.instagram.com
 * (tokens start IGAA); newer apps on Unified login (Facebook Login for
 * Business) get Facebook-style tokens (EAA…) that only graph.facebook.com accepts.
 */
export function graphBase(env: Env): string {
  return `https://${env.IG_GRAPH_HOST || "graph.instagram.com"}/${env.IG_API_VERSION}`;
}

export const usesFacebookGraph = (env: Env) => (env.IG_GRAPH_HOST || "").includes("facebook");

export async function saveTokenRecord(env: Env, rec: TokenRecord): Promise<void> {
  await env.TOKENS.put(TOKEN_KEY, JSON.stringify(rec));
}

/**
 * Refresh a long-lived token (valid 60 days; must be at least 24 h old).
 * GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=…
 */
export async function refreshAccessToken(
  token: string,
  env?: Env,
): Promise<{ ok: true; access_token: string; expires_in: number } | { ok: false; result: IgResult }> {
  // Unified login: swap for a new 60-day token with the app's id and secret.
  const url =
    env && usesFacebookGraph(env)
      ? `${graphBase(env)}/oauth/access_token?grant_type=fb_exchange_token&client_id=${encodeURIComponent(env.FB_APP_ID ?? "")}` +
        `&client_secret=${encodeURIComponent(env.IG_APP_SECRET)}&fb_exchange_token=${encodeURIComponent(token)}`
      : `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`;
  const res = await igGet(url, null);
  if (res.result.outcome !== "ok") return { ok: false, result: res.result };
  const data = res.data as { access_token?: string; expires_in?: number };
  if (!data.access_token || !data.expires_in) {
    return { ok: false, result: { ...res.result, outcome: "transient", message: "refresh response missing fields" } };
  }
  return { ok: true, access_token: data.access_token, expires_in: data.expires_in };
}

export interface IgComment {
  id: string;
  text?: string;
  username?: string;
  from?: { id?: string; username?: string };
  timestamp?: string;
}

/**
 * One page of a media object's comments.
 * GET /{media_id}/comments?fields=id,text,username,from,timestamp&limit=50
 * Pass the previous page's `next` URL to continue.
 */
export async function listComments(
  env: Env,
  token: string,
  mediaIdOrNextUrl: string,
): Promise<{ result: IgResult; comments: IgComment[]; next: string | null }> {
  const url = mediaIdOrNextUrl.startsWith("https://")
    ? mediaIdOrNextUrl
    : `${graphBase(env)}/${encodeURIComponent(mediaIdOrNextUrl)}/comments?fields=id,text,username,from,timestamp&limit=50`;
  const res = await igGet(url, token);
  const data = (res.data ?? {}) as { data?: IgComment[]; paging?: { next?: string } };
  return { result: res.result, comments: data.data ?? [], next: data.paging?.next ?? null };
}

const COMMENT_FIELDS = "id,text,username,from,timestamp";

/** An HTTP 200 whose body isn't what we asked for: worth trying again, never a success. */
const unusableBody = (res: IgResult): IgResult => ({ ...res, outcome: "transient", message: "unusable response body" });

/** One comment. GET /{comment_id}?fields=id,text,username,from,timestamp */
export async function getComment(env: Env, token: string, commentId: string): Promise<{ result: IgResult; comment: IgComment | null }> {
  const res = await igGet(`${graphBase(env)}/${encodeURIComponent(commentId)}?fields=${COMMENT_FIELDS}`, token);
  if (res.result.outcome !== "ok") return { result: res.result, comment: null };
  const c = res.data as IgComment | null;
  return typeof c?.id === "string" ? { result: res.result, comment: c } : { result: unusableBody(res.result), comment: null };
}

/** Most reply pages read for one thread (50 each). */
export const MAX_REPLY_PAGES = 10;

/**
 * Every reply under a top-level comment.
 * GET /{comment_id}/replies?fields=id,text,username,from,timestamp&limit=50
 * A thread with more than `maxPages` pages is not returned in part: the
 * result is `permanent` ("thread too long"), since a reply written from part
 * of the conversation could answer the wrong thing.
 */
export async function listReplies(
  env: Env,
  token: string,
  commentId: string,
  maxPages = MAX_REPLY_PAGES,
): Promise<{ result: IgResult; replies: IgComment[] }> {
  let url: string | null = `${graphBase(env)}/${encodeURIComponent(commentId)}/replies?fields=${COMMENT_FIELDS}&limit=50`;
  const replies: IgComment[] = [];
  let result: IgResult = { outcome: "ok", status: 200 };
  for (let page = 0; url; page++) {
    if (page === maxPages) return { result: { ...result, outcome: "permanent", message: "thread too long" }, replies: [] };
    const res = await igGet(url, token);
    result = res.result;
    if (result.outcome !== "ok") return { result, replies: [] };
    const data = res.data as { data?: unknown; paging?: { next?: string } } | null;
    if (!data || !Array.isArray(data.data)) return { result: unusableBody(result), replies: [] };
    replies.push(...(data.data as IgComment[]));
    url = data.paging?.next ?? null;
  }
  return { result, replies };
}

export interface IgMedia {
  id: string;
  caption?: string;
  media_product_type?: string;
  media_type?: string;
  media_url?: string;
  permalink?: string;
  thumbnail_url?: string;
  timestamp?: string;
}

const MEDIA_FIELDS = "id,caption,media_product_type,media_type,media_url,permalink,thumbnail_url,timestamp";

/** One post, with a fresh media_url (they expire). GET /{media_id}?fields=… */
export async function getMedia(env: Env, token: string, mediaId: string): Promise<{ result: IgResult; media: IgMedia | null }> {
  const res = await igGet(`${graphBase(env)}/${encodeURIComponent(mediaId)}?fields=${MEDIA_FIELDS}`, token);
  const media = res.data as IgMedia | null;
  if (res.result.outcome !== "ok") return { result: res.result, media: null };
  return media?.id ? { result: res.result, media } : { result: unusableBody(res.result), media: null };
}

/** The first page is usually enough; an account that posts a lot gets the largest pages Instagram gives. */
const mediaLimit = (after: string) => (after ? 100 : 25);

/**
 * All the account's posts since a time, newest first, with maybe some older ones.
 * Pages can hold fewer posts than asked for, or none, so only the time, the end of
 * the list or a cursor we already followed ends it.
 * GET /{ig_user_id}/media?fields=…
 * media_url is left out for media with copyrighted audio.
 * When a later page fails, the posts read so far come with that page's result.
 */
export async function listRecentMedia(env: Env, token: string, since: number): Promise<{ result: IgResult; media: IgMedia[] }> {
  const url = `${graphBase(env)}/${encodeURIComponent(env.IG_USER_ID)}/media?fields=${MEDIA_FIELDS}`;
  const media: IgMedia[] = [];
  const followed = new Set<string>();
  let after = "";
  while (true) {
    followed.add(after);
    const res = await igGet(`${url}&limit=${mediaLimit(after)}${after && `&after=${encodeURIComponent(after)}`}`, token);
    const body = (res.data ?? {}) as { data?: IgMedia[]; paging?: { next?: string; cursors?: { after?: string } } };
    media.push(...(body.data ?? []));
    const oldest = parseIgTime(body.data?.at(-1)?.timestamp);
    after = (body.paging?.next && body.paging.cursors?.after) || "";
    const done = followed.has(after) || (oldest !== null && oldest <= since);
    if (res.result.outcome !== "ok" || done) return { result: res.result, media };
  }
}

/** Parse Meta's "2026-12-12T10:00:00+0000" timestamps. */
export function parseIgTime(ts: string | undefined): number | null {
  if (!ts) return null;
  const t = Date.parse(ts.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(t) ? null : t;
}

async function igGet(url: string, token: string | null): Promise<{ result: IgResult; data: unknown }> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(IG_TIMEOUT_MS),
    });
  } catch (err) {
    return { result: { outcome: "transient", status: 0, message: String(err) }, data: null };
  }
  const usagePct = parseUsagePct(res.headers);
  const body = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    // non-JSON body
  }
  if (res.ok) return { result: { outcome: "ok", status: res.status, usagePct }, data: parsed };
  const err = (parsed as IgErrorBody | null)?.error;
  const message = err?.message ?? body.slice(0, 300);
  return {
    result: {
      outcome: classifyIgError(res.status, err?.code, err?.error_subcode, message),
      status: res.status,
      code: err?.code,
      subcode: err?.error_subcode,
      message,
      usagePct,
      body: body.slice(0, 2000),
    },
    data: parsed,
  };
}

/**
 * Send a Private Reply: a DM to the person who wrote the comment.
 * POST /{IG_USER_ID}/messages { recipient: { comment_id }, message: { text } }
 */
export function sendPrivateReply(env: Env, token: string, commentId: string, text: string): Promise<IgResult> {
  return igPost(env, token, `${env.IG_USER_ID}/messages`, {
    recipient: { comment_id: commentId },
    message: { text },
  });
}

/** Public reply under a comment: POST /{comment_id}/replies { message } */
export function postCommentReply(env: Env, token: string, commentId: string, message: string): Promise<IgResult> {
  return igPost(env, token, `${encodeURIComponent(commentId)}/replies`, { message });
}

/**
 * Like a comment from your account. Only the Instagram API with Facebook
 * Login has this (graph.facebook.com, instagram_manage_engagement), so it
 * takes the Facebook Login token, not the Instagram Login one.
 * POST /{ig_user_id}/likes { comment_id } → { success: true }; liking twice is a no-op.
 */
export function likeComment(env: Env, fbToken: string, igUserId: string, commentId: string): Promise<IgResult> {
  const url = `https://graph.facebook.com/${env.FB_API_VERSION ?? "v27.0"}/${encodeURIComponent(igUserId)}/likes`;
  return postJson(url, fbToken, { comment_id: commentId });
}

async function igPost(env: Env, token: string, path: string, payload: unknown): Promise<IgResult> {
  return postJson(`${graphBase(env)}/${path}`, token, payload);
}

async function postJson(url: string, token: string, payload: unknown): Promise<IgResult> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(IG_TIMEOUT_MS),
    });
  } catch (err) {
    return { outcome: "transient", status: 0, message: String(err) };
  }

  const usagePct = parseUsagePct(res.headers);
  if (res.ok) return { outcome: "ok", status: res.status, usagePct };

  const body = await res.text();
  let parsed: IgErrorBody = {};
  try {
    parsed = JSON.parse(body);
  } catch {
    // non-JSON error body
  }
  const code = parsed.error?.code;
  const subcode = parsed.error?.error_subcode;
  const message = parsed.error?.message ?? body.slice(0, 300);
  return {
    outcome: classifyIgError(res.status, code, subcode, message),
    status: res.status,
    code,
    subcode,
    message,
    usagePct,
    body: body.slice(0, 2000),
  };
}
