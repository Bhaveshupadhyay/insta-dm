/**
 * Every 15 minutes, and before the hourly polling sweep: find Reels you posted
 * that aren't in the `reels` table yet, add them, and queue their analysis
 * (src/analyze.ts).
 *
 * Instagram sends no webhook for a new post. The first comment on one does
 * reach the webhook, so a Reel we don't know is looked up then (ensureReel);
 * the timed runs find Reels nobody has commented on yet, and missed webhooks.
 * A new Reel is added with:
 *   - public replies on (public_reply_rate 1);
 *   - no DM (empty dm_template): nobody is DM'd until you set a link with
 *     POST /admin/reels {media_id, keywords, dm_template};
 *   - its caption as the script, until the analysis writes the real one.
 *
 * The hourly sweep picks up comments whose webhook never arrived.
 *
 * Reels of creators connected through /connect are found with their own token,
 * at login and then on the same 15-minute run. Their automation starts off:
 * the creator turns it on in the dashboard.
 */
import { isOwnAccount, loadAccount, pauseOnTokenError, stopped } from "./accounts";
import { notify } from "./alerts";
import { captionScript } from "./analysis";
import { mediaColumns, queueAnalysis } from "./analyze";
import { EXPIRE_AFTER_MS } from "./consumer";
import { getMedia, listRecentMedia, parseIgTime, type IgMedia, type IgResult } from "./instagram";
import { log } from "./log";
import type { Env, ReelRow } from "./types";
import { resetReelCache } from "./webhook";

/** How long a post that isn't a new Reel (a photo, an old Reel) isn't looked up again. */
const NOT_A_REEL_TTL_S = 24 * 60 * 60;

export interface DiscoverResult {
  added: string[];
  /** Reels whose analysis was queued: the new ones, and known ones never analysed. */
  queued: string[];
  /** Instagram's answer, when it didn't give (all of) the posts; the next run looks again. */
  failed?: IgResult;
}

export function isReel(m: IgMedia): boolean {
  return m.media_product_type === "REELS" || (m.media_product_type === undefined && m.media_type === "VIDEO");
}

const isNewReel = (m: IgMedia, now: number) => isReel(m) && (parseIgTime(m.timestamp) ?? now) > now - EXPIRE_AFTER_MS;

/** First line of the caption, for the title. */
export function titleFrom(caption: string | undefined): string | null {
  const line = caption?.split("\n").map((l) => l.trim()).find(Boolean);
  return line ? line.slice(0, 120) : null;
}

/** env.IG_USER_ID is the account to look at: our own, or a connected one (envFor), given as `owner`. */
export async function discoverReels(env: Env, token: string, now: number, owner: string | null = null): Promise<DiscoverResult> {
  const out: DiscoverResult = { added: [], queued: [] };
  const { result, media } = await listRecentMedia(env, token, now - EXPIRE_AFTER_MS);
  if (result.outcome !== "ok") {
    log("warn", "discover.list_failed", { outcome: result.outcome, status: result.status, code: result.code, owner });
    out.failed = result;
  }

  const reels = media.filter((m) => isNewReel(m, now));
  if (reels.length === 0) return out;

  const known = await knownReels(env, reels.map((m) => m.id));

  for (const m of reels) {
    if (!known.has(m.id) && (await addReel(env, m, now, owner))) out.added.push(m.id);
    // Without a key the status stays empty, so a later run picks the Reel up.
    if (env.GEMINI_API_KEY && !known.get(m.id) && (await queueAnalysis(env, m.id, now, { onlyNew: true }))) out.queued.push(m.id);
  }
  log("info", "discover.done", { ...out, owner });
  return out;
}

/** The analysis status of those we have. */
async function knownReels(env: Env, ids: string[]): Promise<Map<string, ReelRow["analysis_status"]>> {
  const known = new Map<string, ReelRow["analysis_status"]>();
  // D1 takes at most 100 values per statement.
  for (let i = 0; i < ids.length; i += 100) {
    const some = ids.slice(i, i + 100);
    const { results } = await env.DB.prepare(`SELECT media_id, analysis_status FROM reels WHERE media_id IN (${some.map(() => "?").join(",")})`)
      .bind(...some)
      .all<Pick<ReelRow, "media_id" | "analysis_status">>();
    for (const r of results) known.set(r.media_id, r.analysis_status);
  }
  return known;
}

/**
 * Import a connected creator's recent Reels. Never throws: a login or a cron run
 * goes on without it, and the next run finds the Reels. Null when it couldn't look.
 */
export async function importReels(env: Env, igUserId: string, now: number): Promise<DiscoverResult | null> {
  if (isOwnAccount(env, igUserId)) return null; // found with the server's own token
  try {
    const acct = await loadAccount(env, igUserId);
    const token = await acct?.token();
    if (!acct || !token) return null;
    const found = await discoverReels(acct.api, token, now, igUserId);
    // A dead token. A missing permission shows when something is sent or read.
    if (found.failed?.outcome === "auth") {
      const reason = `discover:auth:${found.failed.code}`;
      await pauseOnTokenError(env, acct, reason, now, { event: "discover.setup_error", text: reason });
    }
    return found;
  } catch (err) {
    log("error", "discover.import_failed", { ig_user_id: igUserId, error: String(err) });
    return null;
  }
}

export async function discoverForConnectedAccounts(env: Env, now: number): Promise<void> {
  const { results } = await env.DB.prepare("SELECT ig_user_id FROM accounts WHERE ig_user_id <> ? AND paused_at IS NULL ORDER BY ig_user_id")
    .bind(env.IG_USER_ID)
    .all<{ ig_user_id: string }>();
  for (const a of results) await importReels(env, a.ig_user_id, now);
}

/**
 * A comment arrived on a post the webhook didn't know: add the post if it is a
 * new Reel. "ignore": it isn't one, or nothing may be sent now (the timed runs
 * find it later). "retry": Instagram couldn't tell. `owner` is the connected
 * account the comment came to; null = the server's own.
 */
export async function ensureReel(env: Env, mediaId: string, now: number, owner: string | null = null): Promise<"known" | "ignore" | "retry"> {
  if (await env.DB.prepare("SELECT 1 AS x FROM reels WHERE media_id = ?").bind(mediaId).first()) return "known";
  const notReelKey = `not_a_reel:${mediaId}`;
  const acct = await loadAccount(env, owner);
  if (!acct || (!acct.own && acct.paused) || (await stopped(env, acct.id)) || (await env.TOKENS.get(notReelKey))) return "ignore";
  const token = await acct.token();
  if (!token) return "ignore";

  const { result, media } = await getMedia(acct.api, token, mediaId);
  if (!media && result.outcome !== "permanent") {
    log("warn", "discover.lookup_failed", { media_id: mediaId, outcome: result.outcome, status: result.status, code: result.code });
    return "retry";
  }
  if (!media || !isNewReel(media, now)) {
    await env.TOKENS.put(notReelKey, "1", { expirationTtl: NOT_A_REEL_TTL_S });
    return "ignore";
  }
  await addReel(env, media, now, owner);
  if (env.GEMINI_API_KEY) await queueAnalysis(env, mediaId, now, { onlyNew: true });
  log("info", "discover.from_comment", { media_id: mediaId });
  return "known";
}

/** False when another run added it first, or the account was disconnected meanwhile. */
async function addReel(env: Env, m: IgMedia, now: number, owner: string | null = null): Promise<boolean> {
  const c = mediaColumns(m);
  const insert = env.DB.prepare(
    `INSERT INTO reels (media_id, title, keywords, dm_template, faq, script, script_source, public_reply_rate, enabled, created_at,
       permalink, caption, thumbnail_url, posted_at, ig_user_id)
     SELECT CAST(? AS TEXT), CAST(? AS TEXT), '[]', '', NULL, CAST(? AS TEXT), 'caption', 1, CAST(? AS INTEGER), CAST(? AS BIGINT),
       CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS TEXT)
     WHERE CAST(? AS TEXT) IS NULL OR EXISTS (SELECT 1 FROM accounts WHERE ig_user_id = ?)
     ON CONFLICT(media_id) DO NOTHING`,
  ).bind(m.id, titleFrom(m.caption), captionScript(m.caption), owner ? 0 : 1, now, c.permalink, c.caption, c.thumbnail_url, c.posted_at, owner, owner, owner);
  // The update locks the account's row (Postgres): a disconnect runs either before
  // this, and nothing is added, or after it, and deletes the Reel too (removeConnections).
  const { meta } = owner
    ? (await env.DB.batch([env.DB.prepare("UPDATE accounts SET updated_at = updated_at WHERE ig_user_id = ?").bind(owner), insert]))[1]
    : await insert.run();
  if (!meta.changes) return false;
  resetReelCache(); // before anything can fail: the webhook should know the Reel from now on
  if (owner) return true; // the creator sees it in the dashboard
  await notify(
    env,
    "discover.reel_added",
    `New Reel found: ${m.permalink ?? m.id}. Public replies are on; no DMs until you set a link (POST /admin/reels with media_id ${m.id}, keywords and dm_template).`,
    { media_id: m.id },
    "info",
  );
  return true;
}
