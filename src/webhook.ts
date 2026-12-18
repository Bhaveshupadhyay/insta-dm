import { OWN_REEL } from "./accounts";
import { log } from "./log";
import type { CommentMessage, Env, IgWebhookPayload } from "./types";

const SEND_BATCH_MAX = 100; // Cloudflare Queues limit per sendBatch()
const REEL_CACHE_MS = 60_000;

/** Every Reel of our own account, and whether its automation is on. */
let reelCache: { enabled: Map<string, boolean>; at: number } | null = null;

/** Test hook: forget the cached Reel list. */
export function resetReelCache() {
  reelCache = null;
}

async function knownReels(env: Env, now: number): Promise<Map<string, boolean>> {
  if (!reelCache || now - reelCache.at > REEL_CACHE_MS) {
    const { results } = await env.DB.prepare(`SELECT media_id, enabled FROM reels WHERE ${OWN_REEL}`)
      .bind(env.IG_USER_ID)
      .all<{ media_id: string; enabled: number }>();
    reelCache = { enabled: new Map(results.map((r) => [r.media_id, Boolean(r.enabled)])), at: now };
  }
  return reelCache.enabled;
}

/** GET /webhook: Meta's subscription check. */
export function handleVerify(url: URL, env: Env): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (mode === "subscribe" && token && challenge && safeEqual(token, env.WEBHOOK_VERIFY_TOKEN)) {
    return new Response(challenge, { status: 200, headers: { "content-type": "text/plain" } });
  }
  return new Response("forbidden", { status: 403 });
}

/**
 * POST /webhook: verify the signature, queue the comments, return 200.
 * Never calls Instagram or Gemini.
 *
 * A comment on a post we don't know is often the first sign of a new Reel
 * (Instagram sends no webhook for a post): it is queued too, marked, and the
 * consumer looks the post up.
 */
export async function handleEvent(request: Request, env: Env): Promise<Response> {
  const raw = await request.arrayBuffer();
  const sig = request.headers.get("x-hub-signature-256");
  if (!(await verifySignature(env.IG_APP_SECRET, raw, sig))) {
    log("warn", "webhook.bad_signature");
    return new Response("invalid signature", { status: 401 });
  }

  let payload: IgWebhookPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    // Signed but unparseable: nothing Meta can fix by retrying.
    log("warn", "webhook.bad_json");
    return new Response("ok", { status: 200 });
  }

  const now = Date.now();
  const comments = extractComments(payload, now);
  const ownId = env.IG_USER_ID;
  const notOwn = comments.filter((c) => c.user_id !== ownId);

  const toQueue: CommentMessage[] = [];
  let unknownReel = 0;
  if (notOwn.length > 0) {
    const reels = await knownReels(env, now);
    // Accounts connected through onboarding send their comments here too. Only
    // our own posts may be looked up, with our own token.
    const ours = new Set(extractComments({ entry: payload.entry?.filter((e) => e.id === ownId) }, now).map((c) => c.comment_id));
    for (const c of notOwn) {
      const enabled = reels.get(c.media_id);
      if (enabled) toQueue.push(c);
      else if (enabled === undefined && ours.has(c.comment_id)) (unknownReel++, toQueue.push({ ...c, unknown_reel: true }));
    }
  }

  for (let i = 0; i < toQueue.length; i += SEND_BATCH_MAX) {
    await env.COMMENTS_Q.sendBatch(
      toQueue.slice(i, i + SEND_BATCH_MAX).map((body) => ({ body, contentType: "json" })),
    );
  }

  log("info", "webhook.received", {
    comments: comments.length,
    own: comments.length - notOwn.length,
    untracked_reel: notOwn.length - toQueue.length,
    unknown_reel: unknownReel,
    queued: toQueue.length,
  });
  return new Response("ok", { status: 200 });
}

/** Pull comment events out of a webhook payload. */
export function extractComments(payload: IgWebhookPayload, now: number): CommentMessage[] {
  const out: CommentMessage[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "comments") continue;
      const v = change.value;
      const commentId = v?.id;
      const mediaId = v?.media?.id;
      const userId = v?.from?.id;
      if (!commentId || !mediaId || !userId) continue;
      out.push({
        comment_id: commentId,
        media_id: mediaId,
        user_id: userId,
        username: v.from?.username ?? null,
        text: v.text ?? null,
        parent_id: v.parent_id ?? null,
        // entry.time is seconds since epoch; fall back to receive time.
        ts: typeof entry.time === "number" ? entry.time * 1000 : now,
      });
    }
  }
  return out;
}

const encoder = new TextEncoder();

/**
 * Check X-Hub-Signature-256 ("sha256=<hex>") against HMAC-SHA256(secret, body),
 * with a constant-time compare.
 */
export async function verifySignature(
  secret: string,
  body: ArrayBuffer | Uint8Array,
  header: string | null,
): Promise<boolean> {
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return safeEqual(header.slice("sha256=".length).toLowerCase(), expected);
}

/** Constant-time string compare (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}
