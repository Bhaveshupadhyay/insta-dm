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
 * - auth:          token invalid/expired (190) → pause everything
 * - permission:    10 / 200-series → pause everything (setup problem)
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

/** The access token lives in KV (the Worker refreshes it itself in Phase 5). */
export async function getAccessToken(env: Env): Promise<string | null> {
  const raw = await env.TOKENS.get(TOKEN_KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { access_token?: string };
    return v.access_token ?? null;
  } catch {
    return raw; // allow a bare token string
  }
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

async function igPost(env: Env, token: string, path: string, payload: unknown): Promise<IgResult> {
  const url = `https://graph.instagram.com/${env.IG_API_VERSION}/${path}`;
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
