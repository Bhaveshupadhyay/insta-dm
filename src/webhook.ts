import { isOwnAccount, REEL_OF } from "./accounts";
import { log } from "./log";
import type { CommentMessage, Env, IgWebhookPayload } from "./types";

const SEND_BATCH_MAX = 100; // Cloudflare Queues limit per sendBatch()
const REEL_CACHE_MS = 60_000;

interface Known {
  /** Every Reel of the account, and whether its automation is on. */
  reels: Map<string, boolean>;
  username: string | null;
  at: number;
}

/** By account ID. */
const cache = new Map<string, Known>();

/** Forget the cached Reel lists: a Reel or an account changed (or a test begins). */
export function resetReelCache() {
  cache.clear();
}

/** An account's Reels; null when it isn't connected. The server's own account always is. */
async function knownAccount(env: Env, id: string, now: number): Promise<Known | null> {
  const hit = cache.get(id);
  if (hit && now - hit.at <= REEL_CACHE_MS) return hit;
  let username: string | null = null;
  if (!isOwnAccount(env, id)) {
    const row = await env.DB.prepare("SELECT username FROM accounts WHERE ig_user_id = ?").bind(id).first<{ username: string }>();
    if (!row) return null;
    username = row.username;
  }
  const { results } = await env.DB.prepare(`SELECT media_id, enabled FROM reels WHERE ${REEL_OF}`)
    .bind(env.IG_USER_ID, id)
    .all<{ media_id: string; enabled: number }>();
  const known = { reels: new Map(results.map((r) => [r.media_id, Boolean(r.enabled)])), username, at: now };
  cache.set(id, known);
  return known;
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

type Entry = NonNullable<IgWebhookPayload["entry"]>[number];
/** Which of our Meta apps signed the delivery. Both, if they are the same app. */
interface SignedBy {
  /** IG_APP_SECRET: the app the server's own account is on. */
  own: boolean;
  /** LOGIN_APP_SECRET: Makable DM, the app creators connect to. */
  login: boolean;
}

/**
 * The account an entry is for; null = nobody's here. Each app speaks only for its own
 * accounts: the IDs Meta gives commenters differ per app, so a comment of the server's
 * own account heard through Makable DM too could get its author a second DM.
 */
async function accountFor(entry: Entry, signed: SignedBy, env: Env, now: number): Promise<{ id: string; known: Known } | null> {
  if (signed.login && entry.id && !isOwnAccount(env, entry.id)) {
    const known = await knownAccount(env, entry.id, now);
    if (known) return { id: entry.id, known };
  }
  return signed.own ? { id: env.IG_USER_ID, known: (await knownAccount(env, env.IG_USER_ID, now))! } : null;
}

/** An entry's comments that go on the queue, and what happened to the rest. */
async function sortEntry(entry: Entry, signed: SignedBy, env: Env, now: number) {
  const comments = extractComments({ entry: [entry] }, now);
  const out = { comments: comments.length, own: 0, unknown_reel: 0, queue: [] as CommentMessage[] };
  const account = comments.length ? await accountFor(entry, signed, env, now) : null;
  if (!account) return out;
  const { id, known } = account;
  const own = isOwnAccount(env, id);
  for (const c of comments) {
    if (c.user_id === id || (known.username && sameName(c.username, known.username))) {
      out.own++; // written by the account itself
      continue;
    }
    const msg: CommentMessage = own ? c : { ...c, account_id: id };
    const enabled = known.reels.get(c.media_id);
    if (enabled) out.queue.push(msg);
    // Only the account's own posts may be looked up, with its own token.
    else if (enabled === undefined && entry.id === id) (out.unknown_reel++, out.queue.push({ ...msg, unknown_reel: true }));
  }
  return out;
}

export const sameName = (a: string | null | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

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
  const signed: SignedBy = {
    own: await verifySignature(env.IG_APP_SECRET, raw, sig),
    login: await verifySignature(env.LOGIN_APP_SECRET ?? "", raw, sig),
  };
  if (!signed.own && !signed.login) {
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
  const toQueue: CommentMessage[] = [];
  const seen = { comments: 0, own: 0, unknown_reel: 0 };
  for (const entry of payload.entry ?? []) {
    const e = await sortEntry(entry, signed, env, now);
    toQueue.push(...e.queue);
    seen.comments += e.comments;
    seen.own += e.own;
    seen.unknown_reel += e.unknown_reel;
  }

  for (let i = 0; i < toQueue.length; i += SEND_BATCH_MAX) {
    await env.COMMENTS_Q.sendBatch(
      toQueue.slice(i, i + SEND_BATCH_MAX).map((body) => ({ body, contentType: "json" })),
    );
  }

  log("info", "webhook.received", { ...seen, untracked_reel: seen.comments - seen.own - toQueue.length, queued: toQueue.length });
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
