/**
 * Reply threads. On Instagram every reply, including a reply to a reply,
 * hangs under one top-level comment, so a thread is that comment plus its
 * replies. When the comment we're replying to is in a thread, the prompt gets
 * the conversation before it, our own earlier replies included.
 *
 * The thread is read from Instagram, not from D1: D1 never stores comments
 * from our own account, so it has neither the bot's replies as comments nor
 * the ones you write by hand.
 *
 * Long threads are compacted: the top-level comment and the latest messages
 * go in word for word, and the older middle is folded into a summary saved in
 * the `threads` table. The summary is only rewritten when the messages after
 * it outgrow THREAD_BUDGET_CHARS again, so most replies cost no extra call.
 */
import { summarizeThread, type ThreadMessage, type ThreadPrompt } from "./generate";
import { getComment, listReplies, parseIgTime, type IgComment, type IgResult } from "./instagram";
import { log } from "./log";
import { keepSince } from "./retention";
import type { Env } from "./types";

export const DEFAULT_THREAD_REPLIES = 3;
/** Highest max_thread_replies a Reel may set. */
export const MAX_THREAD_REPLIES_LIMIT = 50;
/**
 * Most characters of thread messages, after the top-level comment and the
 * summary, that go in word for word (~3K tokens). The free tier's
 * tokens-per-minute (~16K), not the model's context, is the real limit.
 */
export const THREAD_BUDGET_CHARS = 12_000;
/** Messages always kept word for word when the rest is summarized. */
export const KEEP_RECENT = 4;

/** The reply limit for a Reel: its own setting, else MAX_THREAD_REPLIES, else 3. */
export function threadReplyLimit(env: Env, reelLimit: number | null | undefined): number {
  if (typeof reelLimit === "number" && reelLimit >= 1) return Math.floor(reelLimit);
  const n = Number(env.MAX_THREAD_REPLIES);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_THREAD_REPLIES;
}

/** Public replies the bot has posted, may have posted, or dry-run posted under this top-level comment. */
export async function botRepliesInThread(db: D1Database, rootId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM comments
       WHERE (comment_id = ? OR parent_id = ?) AND reply_status IN ('posting', 'sent', 'dry_run')`,
    )
    .bind(rootId, rootId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export interface CurrentComment {
  comment_id: string;
  username: string | null;
  text: string | null;
  /** ms since epoch */
  commented_at: number;
}

/** Written by our account: its user id, or its username. */
function isOwn(c: IgComment, env: Env): boolean {
  if (c.from?.id && c.from.id === env.IG_USER_ID) return true;
  const own = env.IG_USERNAME?.toLowerCase();
  return !!own && (c.username ?? c.from?.username)?.toLowerCase() === own;
}

function toMessage(c: IgComment, env: Env, fallbackTs: number): ThreadMessage {
  const own = isOwn(c, env);
  const name = c.username ?? c.from?.username;
  return {
    id: c.id,
    ts: parseIgTime(c.timestamp) ?? fallbackTs,
    author: own ? "You" : name ? `@${name}` : "someone",
    own,
    text: c.text ?? "",
  };
}

function currentAsMessage(current: CurrentComment): ThreadMessage {
  return {
    id: current.comment_id,
    ts: current.commented_at,
    author: current.username ? `@${current.username}` : "someone",
    own: false,
    text: current.text ?? "",
  };
}

/**
 * DRY_RUN replies were never posted, so Instagram doesn't list them: add the
 * ones saved in D1, each just after the comment it answered.
 */
async function addDryRunReplies(db: D1Database, rootId: string, root: ThreadMessage, byId: Map<string, ThreadMessage>) {
  const { results } = await db
    .prepare(
      `SELECT comment_id, reply_text, updated_at FROM comments
       WHERE (comment_id = ? OR parent_id = ?) AND reply_status = 'dry_run' AND reply_text IS NOT NULL`,
    )
    .bind(rootId, rootId)
    .all<{ comment_id: string; reply_text: string; updated_at: number }>();
  for (const d of results) {
    const answered = d.comment_id === rootId ? root : byId.get(d.comment_id);
    const ts = Math.max(d.updated_at, (answered?.ts ?? 0) + 1);
    byId.set(`dry:${d.comment_id}`, { id: `dry:${d.comment_id}`, ts, author: "You", own: true, text: d.reply_text });
  }
}

const byTime = (a: ThreadMessage, b: ThreadMessage) => a.ts - b.ts || (a.id < b.id ? -1 : 1);

/** Messages up to `cur`, oldest first, with `cur` last whatever its timestamp says. */
function upTo(messages: Iterable<ThreadMessage>, cur: ThreadMessage): ThreadMessage[] {
  const before = [...messages].filter((m) => m.id !== cur.id && byTime(m, cur) < 0).sort(byTime);
  return [...before, cur];
}

/**
 * The thread up to and including `current`, oldest first, with the top-level
 * comment first. Replies posted after `current` are left out: they get their
 * own reply.
 */
export async function fetchThread(
  env: Env,
  token: string,
  rootId: string,
  current: CurrentComment,
): Promise<{ ok: true; root: ThreadMessage; messages: ThreadMessage[] } | { ok: false; result: IgResult }> {
  const rootRes = await getComment(env, token, rootId);
  if (!rootRes.comment) return { ok: false, result: rootRes.result };
  const repliesRes = await listReplies(env, token, rootId);
  if (repliesRes.result.outcome !== "ok") return { ok: false, result: repliesRes.result };

  const root = toMessage(rootRes.comment, env, 0);
  const byId = new Map<string, ThreadMessage>();
  for (const r of repliesRes.replies) if (r.id !== rootId) byId.set(r.id, toMessage(r, env, current.commented_at));
  // Instagram may not list a brand-new reply yet.
  if (!byId.has(current.comment_id)) byId.set(current.comment_id, currentAsMessage(current));
  await addDryRunReplies(env.DB, rootId, root, byId);

  return { ok: true, root, messages: upTo(byId.values(), byId.get(current.comment_id)!) };
}

const size = (ms: ThreadMessage[]) => ms.reduce((n, m) => n + m.text.length + m.author.length + 2, 0);

interface ThreadRow {
  summary: string;
  summary_through: number;
  through_id: string | null;
  summarized_count: number;
  /** When the oldest comment it retells was written; 0 when unknown. */
  oldest_at: number;
}

const after = (m: ThreadMessage, ts: number, id: string | null) => m.ts > ts || (m.ts === ts && id !== null && m.id > id);

/**
 * What the reply prompt gets for this thread. `messages` is the output of
 * fetchThread: everything after the top-level comment, ending with the
 * comment being replied to (which is not part of the result).
 *
 * Under the budget, every message goes in word for word. Over it, the newest
 * KEEP_RECENT stay word for word and the rest is folded into the saved
 * summary. If the summary can't be written, every message goes in: a long
 * prompt is better than a reply that missed part of the conversation.
 *
 * Instagram also gives us comments older than we may keep. A summary that retells
 * one is used for this reply and not saved.
 */
export async function threadContext(
  env: Env,
  args: { rootId: string; mediaId: string; reelTitle: string | null; root: ThreadMessage; messages: ThreadMessage[]; now: number },
  fetchImpl: typeof fetch = fetch,
  models: string[] = [env.GEMMA_MODEL],
): Promise<ThreadPrompt> {
  const { rootId, root, now } = args;
  const before = args.messages.slice(0, -1); // the newest is the comment itself
  const current = args.messages[args.messages.length - 1];

  const saved = await env.DB.prepare("SELECT summary, summary_through, through_id, summarized_count, oldest_at FROM threads WHERE root_comment_id = ?")
    .bind(rootId)
    .first<ThreadRow>();
  // A summary saved while replying to a later comment covers messages this
  // one never saw; don't use it.
  const usable = saved && current && after(current, saved.summary_through, saved.through_id) ? saved : null;
  const summary = usable?.summary ?? null;
  const covered = usable?.summarized_count ?? 0;
  const fresh = usable ? before.filter((m) => after(m, usable.summary_through, usable.through_id)) : before;

  if (size(fresh) <= THREAD_BUDGET_CHARS || fresh.length <= KEEP_RECENT) {
    return { root, summary, summarizedCount: covered, messages: fresh };
  }

  const fold = fresh.slice(0, fresh.length - KEEP_RECENT);
  const keep = fresh.slice(fresh.length - KEEP_RECENT);
  const res = await summarizeThread(env.GEMINI_API_KEY, models, { reelTitle: args.reelTitle, root, previous: summary, messages: fold }, fetchImpl);
  if (!res.ok) {
    log("warn", "thread.summary_failed", { root_comment_id: rootId, messages: fresh.length, error: res.error });
    return { root, summary, summarizedCount: covered, messages: fresh };
  }

  const last = fold[fold.length - 1];
  const count = covered + fold.length;
  const thread: ThreadPrompt = { root, summary: res.summary, summarizedCount: count, messages: keep };
  const oldest = Math.min(root.ts, usable?.oldest_at ?? Infinity, ...fold.map((m) => m.ts));
  if (oldest < keepSince(now)) return thread;
  // Only move the summary forward: a later comment may have saved a newer one meanwhile.
  await env.DB.prepare(
    `INSERT INTO threads (root_comment_id, media_id, summary, summary_through, through_id, summarized_count, oldest_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(root_comment_id) DO UPDATE SET
       summary = excluded.summary, summary_through = excluded.summary_through, through_id = excluded.through_id,
       summarized_count = excluded.summarized_count, oldest_at = excluded.oldest_at, updated_at = excluded.updated_at
     WHERE excluded.summary_through > threads.summary_through
        OR (excluded.summary_through = threads.summary_through AND excluded.through_id > threads.through_id)`,
  )
    .bind(rootId, args.mediaId, res.summary, last.ts, last.id, count, oldest, now)
    .run();
  log("info", "thread.summarized", { root_comment_id: rootId, summarized: count, kept: keep.length });
  return thread;
}
