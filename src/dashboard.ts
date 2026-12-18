/**
 * The dashboard's API (docs/PRODUCT_PLAN.md, 5.3), for the React app in web/.
 * Every route works on the account of the session cookie (src/onboarding.ts)
 * and on nothing else: a Reel of another account is a 404.
 *
 *   GET   /api/me                      the account, its settings, what is live
 *   POST  /api/switch {id}             another account of the same connection
 *   PUT   /api/settings                {voice?, dm_per_hour?}
 *   POST  /api/pause  /api/resume
 *   GET   /api/reels                   POST /api/reels/import: look for new ones now
 *   GET   /api/reels/:id               PATCH /api/reels/:id  {automation_on?, reply_rate?, max_thread_replies?, faq?, script?}
 *   PUT   /api/reels/:id/cta           the creator's call to action and DM
 *   POST  /api/reels/:id/analyze       POST /api/reels/:id/video  (the body is the file)
 *   GET   /api/reels/:id/comments      ?filter=all|dm|replied|skipped&before=
 *   GET   /api/admin                   the operator only, as are:
 *   POST  /api/admin/accounts/:id/pause  …/resume
 *   POST  /api/admin/pause  /api/admin/resume  /api/admin/replay-dlq
 *
 * Disconnecting (which deletes the account's data) is POST /account/disconnect.
 */
import { audit, isOwnAccount, REEL_OF, stopped } from "./accounts";
import { analyseGivenScript, body, HttpError, MAX_DM_CHARS, parseMaxThreadReplies, pause, reanalyze, replayDlq, resume, safeParse, stats, uploadReelVideo } from "./admin";
import type { ActivityFilter, ApiAccount, ApiActivity, ApiAdmin, ApiComment, ApiCta, ApiMe, ApiReel, ApiReelDetail } from "./api-types";
import { discoverReels, importReels } from "./discover";
import { MAX_SCRIPT_CHARS } from "./generate";
import { getTokenRecord, PAUSED_KEY } from "./instagram";
import { log } from "./log";
import { connectionAccounts, getAccount, loginConfigured, sameOrigin, sessionAccount, sessionCookie, type AccountRow } from "./onboarding";
import { dmLimit, serverDmLimit } from "./ratelimit";
import { dmsEnabled, isDryRun, type CtaRow, type Env, type ReelRow } from "./types";
import { DEFAULT_VOICE, EXAMPLE_REPLIES, parseVoice, VOICE_FORMS, VOICE_LANGUAGES, type Voice } from "./voice";
import { resetReelCache } from "./webhook";

/** Each analysis costs a Gemini video call. */
export const ANALYSES_PER_DAY = 30;
const ACTIVITY_PAGE = 30;
const REELS_MAX = 200;

const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });

interface Ctx {
  request: Request;
  /**
   * On Postgres its DB shows this account's rows only, and no token, whatever the SQL
   * says (row-level security). On the operator's routes it is the same as `server`.
   */
  env: Env;
  /** Every account's rows: only for the session's own connection and calls to Instagram. */
  server: Env;
  url: URL;
  account: AccountRow;
  /** The :id in the path. */
  id: string;
}
type Handler = (c: Ctx) => Promise<Response>;

/** Exported for the test that checks every one of them against another account. */
export const ROUTES: Record<string, Handler> = {
  "GET /me": async (c) => json(await me(c)),
  "POST /switch": switchAccount,
  "PUT /settings": saveSettings,
  "POST /pause": (c) => setPaused(c, true),
  "POST /resume": (c) => setPaused(c, false),
  "GET /reels": async (c) => json({ reels: await listReels(c) }),
  "POST /reels/import": importNow,
  "GET /reels/:id": async (c) => json(await reelDetail(c)),
  "PATCH /reels/:id": patchReel,
  "PUT /reels/:id/cta": saveCta,
  "POST /reels/:id/analyze": analyzeReel,
  "POST /reels/:id/video": uploadVideo,
  "GET /reels/:id/comments": async (c) => json(await activity(c)),
  "GET /admin": async (c) => json(await adminOverview(c)),
  "POST /admin/accounts/:id/pause": (c) => adminSetPaused(c, true),
  "POST /admin/accounts/:id/resume": (c) => adminSetPaused(c, false),
  "POST /admin/pause": async (c) => json(await pause(c.env, { reason: "dashboard" })),
  "POST /admin/resume": async (c) => json(await resume(c.env)),
  "POST /admin/replay-dlq": async (c) => json(await replayDlq(c.env, {})),
};

function match(method: string, path: string): { handler: Handler; route: string; id: string } | null {
  const parts = path.split("/").slice(2);
  for (const [route, handler] of Object.entries(ROUTES)) {
    const [m, pattern] = route.split(" ");
    const want = pattern.split("/").slice(1);
    if (m !== method || want.length !== parts.length) continue;
    if (want.every((w, i) => w === parts[i] || (w === ":id" && /^[\w-]{1,64}$/.test(parts[i])))) {
      return { handler, route, id: parts[want.indexOf(":id")] ?? "" };
    }
  }
  return null;
}

export async function handleDashboard(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const found = match(request.method, url.pathname);
  if (!found) return json({ error: "not found" }, 404);
  if (request.method !== "GET" && !sameOrigin(request, url)) return json({ error: "forbidden" }, 403);
  const account = loginConfigured(env) ? await sessionAccount(request, env) : null;
  if (!account) return json({ error: "Please sign in again." }, 401);
  if (found.route.includes(" /admin") && !isOwnAccount(env, account.ig_user_id)) return json({ error: "not found" }, 404);
  try {
    const tenant = found.route.includes(" /admin") || !env.tenantDb ? env : { ...env, DB: env.tenantDb(account.ig_user_id) };
    return await found.handler({ request, env: tenant, server: env, url, account, id: found.id });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    log("error", "dashboard.error", { route: found.route, error: String(err) });
    return json({ error: "Something went wrong on our side. Please try again." }, 500);
  }
}

// ---------- account ----------

const accountOut = (a: AccountRow): ApiAccount => ({ id: a.ig_user_id, username: a.username, name: a.name, picture: a.profile_picture_url });

/** The server's own account answers with src/voice.ts until it saves a voice here. */
const defaultVoice = (env: Env, id: string): Voice =>
  isOwnAccount(env, id) ? { ...DEFAULT_VOICE, forms: "masculine", examples: EXAMPLE_REPLIES } : DEFAULT_VOICE;

async function me({ env, server, account }: Ctx): Promise<ApiMe> {
  const own = isOwnAccount(env, account.ig_user_id);
  const others = (await connectionAccounts(server, account)).filter((a) => a.ig_user_id !== account.ig_user_id);
  const max = serverDmLimit(env);
  return {
    account: {
      ...accountOut(account),
      connected_at: account.connected_at,
      webhooks: Boolean(account.webhooks_subscribed),
      token_expires_at: account.token_expires_at,
    },
    others: others.map(accountOut),
    operator: own,
    live: true,
    dms_live: dmsEnabled(env),
    dry_run: isDryRun(env),
    server_paused: (await stopped(env, account.ig_user_id)) !== null,
    settings: {
      voice: parseVoice(account.voice),
      voice_default: defaultVoice(env, account.ig_user_id),
      dm_per_hour: dmLimit(env, account.ig_user_id, account.dm_per_hour),
      dm_per_hour_max: max,
      paused_by: account.paused_at ? (account.paused_by ?? "creator") : null,
    },
  };
}

async function switchAccount({ request, server, account }: Ctx): Promise<Response> {
  const { id } = await body(request);
  const target = (await connectionAccounts(server, account)).find((a) => a.ig_user_id === id);
  if (!target) throw new HttpError(404, "That account isn't part of this connection.");
  return json({ ok: true }, 200, { "set-cookie": await sessionCookie(server, target) });
}

async function saveSettings({ request, env, account }: Ctx): Promise<Response> {
  const b = await body(request);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (b.voice !== undefined) {
    sets.push("voice = ?");
    values.push(JSON.stringify(checkVoice(b.voice)));
  }
  if (b.dm_per_hour !== undefined) {
    const max = serverDmLimit(env);
    const n = b.dm_per_hour;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > max) throw new HttpError(400, `The hourly DM limit must be a whole number from 0 to ${max}.`);
    sets.push("dm_per_hour = ?");
    values.push(n);
  }
  if (!sets.length) throw new HttpError(400, "Nothing to save.");
  await env.DB.batch([
    env.DB.prepare(`UPDATE accounts SET ${sets.join(", ")}, updated_at = ? WHERE ig_user_id = ?`).bind(...values, Date.now(), account.ig_user_id),
    audit(env, account.ig_user_id, "creator", "settings", b),
  ]);
  return json({ ok: true });
}

function text(v: unknown, what: string, max: number, required = false): string {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string") throw new HttpError(400, `${what} must be text.`);
  const t = v.trim();
  if (required && !t) throw new HttpError(400, `${what} can't be empty.`);
  if (t.length > max) throw new HttpError(400, `${what} can be at most ${max} characters (it has ${t.length}).`);
  return t;
}

function oneOf<T extends string>(v: unknown, options: readonly T[], what: string): T {
  if (!options.includes(v as T)) throw new HttpError(400, `${what} must be one of: ${options.join(", ")}.`);
  return v as T;
}

function checkVoice(v: unknown): Voice {
  if (!v || typeof v !== "object") throw new HttpError(400, "voice must be an object.");
  const { language, forms, tone, examples } = v as Record<string, unknown>;
  if (!Array.isArray(examples) || examples.length > 10) throw new HttpError(400, "You can give up to 10 example replies.");
  return {
    language: oneOf(language, VOICE_LANGUAGES, "language"),
    forms: oneOf(forms, VOICE_FORMS, "forms"),
    tone: text(tone, "The tone", 500, true),
    examples: examples.map((e: { comment?: unknown; reply?: unknown } | null) => ({
      comment: text(e?.comment, "An example comment", 200, true),
      reply: text(e?.reply, "An example reply", 120, true),
    })),
  };
}

/** A creator can't lift a pause the operator put on their account. */
async function setPaused({ env, account }: Ctx, on: boolean): Promise<Response> {
  if (account.paused_by === "operator" && account.paused_at) throw new HttpError(409, "Makable paused this account. Please write to support@makable.tech.");
  await writePause(env, account.ig_user_id, on ? "creator" : null, "creator");
  return json({ ok: true });
}

async function writePause(env: Env, id: string, by: "creator" | "operator" | null, actor: "creator" | "operator") {
  const now = Date.now();
  // The creator's own change must not undo an operator's pause made a moment ago.
  const guard = actor === "creator" ? " AND (paused_at IS NULL OR paused_by IS NULL OR paused_by <> 'operator')" : "";
  await env.DB.batch([
    env.DB.prepare(`UPDATE accounts SET paused_at = ?, paused_by = ?, pause_reason = NULL, updated_at = ? WHERE ig_user_id = ?${guard}`).bind(by ? now : null, by, now, id),
    audit(env, id, actor, by ? "pause" : "resume"),
  ]);
  log("info", by ? "dashboard.paused" : "dashboard.resumed", { ig_user_id: id, actor });
}

// ---------- reels ----------

type Counts = { comments: number; dms: number; replies: number };
type ReelWithCta = ReelRow & { cta_source: string | null };

function reelOut(r: ReelWithCta, n: Counts | undefined): ApiReel {
  return {
    id: r.media_id,
    title: r.title,
    caption: r.caption,
    permalink: r.permalink,
    thumbnail: r.thumbnail_url,
    posted_at: r.posted_at ?? r.created_at,
    status: r.analysis_status,
    automation_on: Boolean(r.enabled),
    // dm_template is what the consumer sends, so it decides whether a DM is on.
    cta: r.dm_template.trim() ? "on" : r.cta_source === "detected" ? "detected" : r.cta_source ? "off" : "none",
    comments: n?.comments ?? 0,
    dms: n?.dms ?? 0,
    replies: n?.replies ?? 0,
  };
}

const REEL_COLUMNS = "r.*, (SELECT source FROM ctas WHERE ctas.media_id = r.media_id) AS cta_source";

async function counts(env: Env, ids: string[]): Promise<Map<string, Counts>> {
  if (!ids.length) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT media_id, COUNT(*) AS comments,
       COUNT(CASE WHEN dm_status IN ('sent', 'dry_run') THEN 1 END) AS dms,
       COUNT(CASE WHEN reply_status IN ('sent', 'dry_run') THEN 1 END) AS replies
     FROM comments WHERE media_id IN (${ids.map(() => "?").join(",")}) GROUP BY media_id`,
  )
    .bind(...ids)
    .all<Counts & { media_id: string }>();
  return new Map(results.map((r) => [r.media_id, r]));
}

async function listReels({ env, account }: Ctx): Promise<ApiReel[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${REEL_COLUMNS} FROM reels r WHERE ${REEL_OF} ORDER BY COALESCE(posted_at, created_at) DESC LIMIT ${REELS_MAX}`,
  )
    .bind(env.IG_USER_ID, account.ig_user_id)
    .all<ReelWithCta>();
  const n = new Map<string, Counts>();
  // D1 takes at most 100 values per statement.
  for (let i = 0; i < results.length; i += 100) {
    for (const [id, c] of await counts(env, results.slice(i, i + 100).map((r) => r.media_id))) n.set(id, c);
  }
  return results.map((r) => reelOut(r, n.get(r.media_id)));
}

/** The Reel, if it is this account's. Every /reels/:id route starts here. */
async function ownedReel({ env, account, id }: Ctx): Promise<ReelWithCta> {
  const row = await env.DB.prepare(`SELECT ${REEL_COLUMNS} FROM reels r WHERE media_id = ? AND ${REEL_OF}`)
    .bind(id, env.IG_USER_ID, account.ig_user_id)
    .first<ReelWithCta>();
  if (!row) throw new HttpError(404, "We can't find that Reel.");
  return row;
}

const strings = (s: string): string[] => safeParse(s, []) as string[];

async function reelDetail(c: Ctx): Promise<ApiReelDetail> {
  const r = await ownedReel(c);
  const cta = await c.env.DB.prepare("SELECT * FROM ctas WHERE media_id = ?").bind(r.media_id).first<CtaRow>();
  return {
    reel: {
      ...reelOut(r, (await counts(c.env, [r.media_id])).get(r.media_id)),
      script: r.script,
      script_source: r.script_source,
      reply_rate: r.public_reply_rate,
      max_thread_replies: r.max_thread_replies ?? null,
      faq: r.faq ?? "",
    },
    analysis: r.analysis ? (safeParse(r.analysis, null) as ApiReelDetail["analysis"]) : null,
    cta: ctaOut(r, cta),
  };
}

/** A DM set through the admin API (no ctas row, or a newer text) is shown as it will be sent. */
function ctaOut(r: ReelRow, cta: CtaRow | null): ApiCta | null {
  const live = r.dm_template.trim();
  if (!cta && !live) return null;
  const out: ApiCta = {
    source: cta?.source ?? "manual",
    offer: cta?.offer ?? "",
    intent: cta?.intent ?? "",
    example_phrases: cta ? strings(cta.example_phrases) : strings(r.keywords),
    dm_message: cta?.dm_message ?? "",
    dm_link: cta?.dm_link ?? "",
    enabled: Boolean(live),
  };
  return live && live !== dmText(out.dm_message, out.dm_link) ? { ...out, dm_message: live, dm_link: "" } : out;
}

/** The DM exactly as it is sent: the creator's words, then their link. */
export function dmText(message: string, link: string): string {
  return !link || message.includes(link) ? message : `${message}\n${link}`;
}

async function importNow(c: Ctx): Promise<Response> {
  const { server: env, account } = c; // needs the token, and adds Reels
  const now = Date.now();
  const token = isOwnAccount(env, account.ig_user_id) ? (await getTokenRecord(env))?.access_token : null;
  const found = token ? await discoverReels(env, token, now) : await importReels(env, account.ig_user_id, now);
  if (!found) throw new HttpError(502, "We couldn't reach Instagram. Please try again in a minute.");
  return json({ added: found.added.length });
}

async function patchReel(c: Ctx): Promise<Response> {
  const { env, account } = c;
  const reel = await ownedReel(c);
  const b = await body(c.request);
  const set: Record<string, unknown> = {};
  if (b.automation_on !== undefined) {
    if (typeof b.automation_on !== "boolean") throw new HttpError(400, "automation_on must be true or false.");
    set.enabled = b.automation_on ? 1 : 0;
  }
  if (b.reply_rate !== undefined) {
    if (typeof b.reply_rate !== "number" || !(b.reply_rate >= 0 && b.reply_rate <= 1)) throw new HttpError(400, "reply_rate must be from 0 to 1.");
    set.public_reply_rate = b.reply_rate;
  }
  if (b.max_thread_replies !== undefined) set.max_thread_replies = parseMaxThreadReplies(b.max_thread_replies);
  if (b.faq !== undefined) set.faq = text(b.faq, "The FAQ", 3000) || null;
  if (b.script !== undefined) {
    set.script = text(b.script, "The script", MAX_SCRIPT_CHARS, true);
    set.script_source = "manual"; // never overwritten by an analysis
  }
  const columns = Object.keys(set);
  if (!columns.length) throw new HttpError(400, "Nothing to save.");
  const sql = `UPDATE reels SET ${columns.map((k) => `${k} = ?`).join(", ")} WHERE media_id = ? AND ${REEL_OF}`;
  await env.DB.batch([
    env.DB.prepare(sql).bind(...Object.values(set), reel.media_id, env.IG_USER_ID, account.ig_user_id),
    audit(env, account.ig_user_id, "creator", "reel", { media_id: reel.media_id, changed: columns }),
  ]);
  resetReelCache();
  if (set.script) await analyseGivenScript(env, reel);
  return json(await reelDetail(c));
}

async function saveCta(c: Ctx): Promise<Response> {
  const { env, account } = c;
  const reel = await ownedReel(c);
  const b = await body(c.request);
  const phrases = b.example_phrases ?? [];
  if (!Array.isArray(phrases) || phrases.length > 20) throw new HttpError(400, "You can give up to 20 example comments.");
  if (typeof b.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false.");
  const cta = {
    offer: text(b.offer, "The offer", 200),
    intent: text(b.intent, "Who should get it", 300),
    phrases: JSON.stringify([...new Set(phrases.map((p) => text(p, "An example comment", 60, true)))]),
    message: text(b.dm_message, "The message", MAX_DM_CHARS, b.enabled),
    link: text(b.dm_link, "The link", 500),
  };
  if (cta.link && !isWebLink(cta.link)) throw new HttpError(400, "The link must be a full address, like https://example.com/course.");
  const dm = dmText(cta.message, cta.link);
  if (dm.length > MAX_DM_CHARS) throw new HttpError(400, `The message and link together can be at most ${MAX_DM_CHARS} characters (they have ${dm.length}).`);

  // The consumer sends dm_template and gives the phrases to the model as context.
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO ctas (media_id, source, offer, intent, example_phrases, dm_message, dm_link, enabled, updated_at)
       SELECT media_id, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS INTEGER), CAST(? AS BIGINT)
       FROM reels WHERE media_id = ? AND ${REEL_OF}
       ON CONFLICT(media_id) DO UPDATE SET source = CASE WHEN ctas.source = 'manual' THEN 'manual' ELSE 'edited' END,
         offer = excluded.offer, intent = excluded.intent, example_phrases = excluded.example_phrases,
         dm_message = excluded.dm_message, dm_link = excluded.dm_link, enabled = excluded.enabled, updated_at = excluded.updated_at`,
    ).bind("manual", cta.offer || null, cta.intent || null, cta.phrases, cta.message || null, cta.link || null, b.enabled ? 1 : 0, now, reel.media_id, env.IG_USER_ID, account.ig_user_id),
    env.DB.prepare(`UPDATE reels SET dm_template = ?, keywords = ? WHERE media_id = ? AND ${REEL_OF}`).bind(b.enabled ? dm : "", cta.phrases, reel.media_id, env.IG_USER_ID, account.ig_user_id),
    audit(env, account.ig_user_id, "creator", "cta", { media_id: reel.media_id, enabled: b.enabled }),
  ]);
  return json(await reelDetail(c));
}

function isWebLink(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname.includes(".") && !/\s/.test(s);
  } catch {
    return false;
  }
}

// ---------- analysis ----------

const BUSY = new Set(["queued", "fetching", "analyzing"]);
const usageKey = (id: string, now = Date.now()) => `analyses:${id}:${new Date(now).toISOString().slice(0, 10)}`;
const analysesToday = async (env: Env, id: string) => Number(await env.TOKENS.get(usageKey(id))) || 0;

/** Room for one more analysis today? Approximate on purpose: it bounds the Gemini bill, not a right. */
async function spendAnalysis({ env, account }: Ctx) {
  const used = await analysesToday(env, account.ig_user_id);
  if (used >= ANALYSES_PER_DAY) throw new HttpError(429, "You've reached today's limit for analysing Reels. Please try again tomorrow.");
  await env.TOKENS.put(usageKey(account.ig_user_id), String(used + 1), { expirationTtl: 2 * 24 * 3600 });
}

async function analyzeReel(c: Ctx): Promise<Response> {
  const reel = await ownedReel(c);
  if (BUSY.has(reel.analysis_status ?? "")) throw new HttpError(409, "We're already working on this Reel.");
  await spendAnalysis(c);
  await reanalyze(c.env, reel.media_id);
  return json(await reelDetail(c), 202);
}

async function uploadVideo(c: Ctx): Promise<Response> {
  const reel = await ownedReel(c);
  await spendAnalysis(c);
  await uploadReelVideo(c.env, reel.media_id, c.request);
  return json(await reelDetail(c), 202);
}

// ---------- activity ----------

const FILTERS: Record<ActivityFilter, string> = {
  all: "1 = 1",
  dm: "dm_status IN ('sent', 'dry_run')",
  replied: "reply_status IN ('sent', 'dry_run')",
  skipped: "dm_status NOT IN ('sent', 'dry_run', 'pending', 'sending') AND reply_status IN ('skipped', 'failed', 'pending')",
};

async function activity(c: Ctx): Promise<ApiActivity> {
  const reel = await ownedReel(c);
  const filter = FILTERS[(c.url.searchParams.get("filter") ?? "all") as ActivityFilter];
  if (!filter) throw new HttpError(400, "unknown filter");
  const cursor = /^(\d{1,16})\.([\w-]{1,64})$/.exec(c.url.searchParams.get("before") ?? "");
  const before = cursor ? " AND (commented_at < ? OR (commented_at = ? AND comment_id < ?))" : "";
  const at = Number(cursor?.[1]);
  const { results } = await c.env.DB.prepare(
    `SELECT comment_id, username, text, commented_at, label, confidence, dm_status, reply_status, reply_text
     FROM comments WHERE media_id = ? AND ${filter}${before}
     ORDER BY commented_at DESC, comment_id DESC LIMIT ${ACTIVITY_PAGE + 1}`,
  )
    .bind(reel.media_id, ...(cursor ? [at, at, cursor[2]] : []))
    .all<Omit<ApiComment, "id" | "at"> & { comment_id: string; commented_at: number }>();
  const page = results.slice(0, ACTIVITY_PAGE);
  const last = page.at(-1);
  return {
    comments: page.map(({ comment_id, commented_at, ...r }) => ({ id: comment_id, at: commented_at, ...r })),
    next: results.length > ACTIVITY_PAGE && last ? `${last.commented_at}.${last.comment_id}` : null,
  };
}

// ---------- admin ----------

async function adminOverview({ env, url }: Ctx): Promise<ApiAdmin> {
  const { results: accounts } = await env.DB.prepare("SELECT * FROM accounts ORDER BY connected_at DESC").all<AccountRow>();
  const { results: reels } = await env.DB.prepare(
    `SELECT COALESCE(ig_user_id, ?) AS owner, COUNT(*) AS reels,
       COUNT(CASE WHEN analysis_status = 'needs_input' THEN 1 END) AS needs_input,
       COUNT(CASE WHEN analysis_status = 'failed' THEN 1 END) AS failed
     FROM reels GROUP BY 1`,
  )
    .bind(env.IG_USER_ID)
    .all<{ owner: string; reels: number; needs_input: number; failed: number }>();
  const byOwner = new Map(reels.map((r) => [r.owner, r]));
  const s = await stats(env, url);
  return {
    accounts: await Promise.all(
      accounts.map(async (a) => ({
        ...accountOut(a),
        own: isOwnAccount(env, a.ig_user_id),
        connected_at: a.connected_at,
        token_expires_at: a.token_expires_at,
        webhooks: Boolean(a.webhooks_subscribed),
        paused_by: a.paused_at ? (a.paused_by ?? "creator") : null,
        dm_per_hour: dmLimit(env, a.ig_user_id, a.dm_per_hour),
        reels: byOwner.get(a.ig_user_id)?.reels ?? 0,
        needs_input: byOwner.get(a.ig_user_id)?.needs_input ?? 0,
        failed: byOwner.get(a.ig_user_id)?.failed ?? 0,
        analyses_today: await analysesToday(env, a.ig_user_id),
      })),
    ),
    stats: {
      dms_last_hour: s.dms_last_hour,
      dm_budget_left: s.dm_budget_left,
      dm_status: s.dm_status,
      reply_status: s.reply_status,
      dead_letters: s.dead_letters,
    },
    server_paused: await env.TOKENS.get(PAUSED_KEY),
  };
}

async function adminSetPaused({ env, id }: Ctx, on: boolean): Promise<Response> {
  if (!(await getAccount(env, id))) throw new HttpError(404, "No such account.");
  await writePause(env, id, on ? "operator" : null, "operator");
  return json({ ok: true });
}
