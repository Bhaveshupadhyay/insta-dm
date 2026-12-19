/**
 * The dashboard's API (docs/PRODUCT_PLAN.md, 5.3), for the React app in web/.
 * Every route works on the account of the session cookie (src/onboarding.ts)
 * and on nothing else: a Reel of another account is a 404.
 *
 *   GET   /api/me                      the account, its settings, what is live
 *   POST  /api/switch {id}             another account of the same connection
 *   PUT   /api/settings                {voice?, dm_per_hour?, dm_footer?}
 *   POST  /api/pause  /api/resume
 *   GET   /api/reels                   POST /api/reels/import: look for new ones now
 *   GET   /api/reels/:id               PATCH /api/reels/:id  {automation_on?, reply_rate?, max_thread_replies?, faq?, script?}
 *   PUT   /api/reels/:id/cta           the creator's call to action and DM
 *   POST  /api/reels/:id/analyze       POST /api/reels/:id/video  (the body is the file)
 *   GET   /api/reels/:id/comments      ?filter=all|dm|replied|skipped&before=
 *   POST  /api/reels/:id/try {comment}  what that comment would get; nothing is sent
 *   POST  /api/reels/:id/check         look for comments now, not at the next webhook or hourly sweep
 *   GET   /api/review                  comments we weren't sure about
 *   POST  /api/review/:id {action}     "dm" or "skip"; answers with what is left
 *   GET   /api/admin                   the operator only, as are:
 *   POST  /api/admin/accounts/:id/pause  …/resume
 *   POST  /api/admin/pause  /api/admin/resume  /api/admin/replay-dlq
 *
 * Disconnecting (which deletes the account's data) is POST /account/disconnect.
 */
import { audit, isOwnAccount, loadAccount, REEL_OF, stopped } from "./accounts";
import { analyseGivenScript, body, decideReview, HttpError, parseMaxThreadReplies, pause, reanalyze, replayDlq, resume, safeParse, stats, uploadReelVideo, waitsForScript } from "./admin";
import type { ActivityFilter, ApiAccount, ApiActivity, ApiAdmin, ApiCheck, ApiComment, ApiCta, ApiMe, ApiReel, ApiReelDetail, ApiReview } from "./api-types";
import { keywordForm } from "./classify";
import { EXPIRE_AFTER_MS } from "./consumer";
import { sweepReel } from "./cron";
import { discoverReels, importReels } from "./discover";
import { FOOTER_CHARS, MAX_DM_CHARS } from "./dm-text";
import { MAX_SCRIPT_CHARS } from "./generate";
import { getTokenRecord, PAUSED_KEY } from "./instagram";
import { log } from "./log";
import { connectionAccounts, getAccount, loginConfigured, sameOrigin, sessionAccount, sessionCookie, type AccountRow } from "./onboarding";
import { dmLimit, HOUR_MS, serverDmLimit } from "./ratelimit";
import { isErased } from "./retention";
import { tryComment } from "./try-it";
import { dmsEnabled, isDryRun, type CtaRow, type Env, type ReelRow } from "./types";
import { DEFAULT_VOICE, EXAMPLE_REPLIES, parseVoice, VOICE_FORMS, VOICE_LANGUAGES, type Voice } from "./voice";
import { resetReelCache } from "./webhook";

/** Each analysis costs a Gemini video call. */
export const ANALYSES_PER_DAY = 30;
/** Each one costs a classification and a reply. */
export const TRIES_PER_DAY = 50;
const CHECKS_PER_DAY = 200;
const ACTIVITY_PAGE = 30;
const REVIEW_PAGE = 50;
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
  "POST /reels/:id/try": tryIt,
  "POST /reels/:id/check": checkComments,
  "GET /review": async (c) => json(await review(c)),
  "POST /review/:id": decideOne,
  "GET /admin": async (c) => json(await adminOverview(c)),
  "POST /admin/accounts/:id/pause": (c) => adminSetPaused(c, true),
  "POST /admin/accounts/:id/resume": (c) => adminSetPaused(c, false),
  "POST /admin/pause": async (c) => json(await pause(c.env, { reason: "dashboard" })),
  "POST /admin/resume": async (c) => json(await resume(c.env)),
  "POST /admin/replay-dlq": async (c) => json(await replayDlq(c.env, {})),
};

/** The pattern's part, or anything that looks like an ID for :id. */
const fits = (want: string, part: string) => (want === ":id" ? /^[\w-]{1,64}$/.test(part) : want === part);

function match(method: string, path: string): { handler: Handler; route: string; id: string } | null {
  const parts = path.split("/").slice(2);
  for (const [route, handler] of Object.entries(ROUTES)) {
    const [m, pattern] = route.split(" ");
    const want = pattern.split("/").slice(1);
    if (m !== method || want.length !== parts.length) continue;
    if (want.every((w, i) => fits(w, parts[i]))) return { handler, route, id: parts[want.indexOf(":id")] ?? "" };
  }
  return null;
}

export async function handleDashboard(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const found = match(request.method, url.pathname);
  if (!found) return json({ error: "not found" }, 404);
  try {
    const account = await signedIn(request, env, url, found.route);
    const tenant = found.route.includes(" /admin") || !env.tenantDb ? env : { ...env, DB: env.tenantDb(account.ig_user_id) };
    return await found.handler({ request, env: tenant, server: env, url, account, id: found.id });
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    log("error", "dashboard.error", { route: found.route, error: String(err) });
    return json({ error: "Something went wrong on our side. Please try again." }, 500);
  }
}

/** Only our own pages may change something. */
const originOk = (request: Request, url: URL) => request.method === "GET" || sameOrigin(request, url);

/** The /admin routes are for the operator. */
const mayUse = (env: Env, account: AccountRow, route: string) => !route.includes(" /admin") || isOwnAccount(env, account.ig_user_id);

/** The session's account, if it may use this route. */
async function signedIn(request: Request, env: Env, url: URL, route: string): Promise<AccountRow> {
  if (!originOk(request, url)) throw new HttpError(403, "forbidden");
  const account = loginConfigured(env) ? await sessionAccount(request, env) : null;
  if (!account) throw new HttpError(401, "Please sign in again.");
  if (!mayUse(env, account, route)) throw new HttpError(404, "not found");
  return account;
}

// ---------- account ----------

const accountOut = (a: AccountRow): ApiAccount => ({ id: a.ig_user_id, username: a.username, name: a.name, picture: a.profile_picture_url });

/** The server's own account answers with src/voice.ts until it saves a voice here. */
const defaultVoice = (env: Env, id: string): Voice =>
  isOwnAccount(env, id) ? { ...DEFAULT_VOICE, forms: "masculine", examples: EXAMPLE_REPLIES } : DEFAULT_VOICE;

async function me(c: Ctx): Promise<ApiMe> {
  const { env, server, account } = c;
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
    own_username: [account, ...others].find((a) => isOwnAccount(env, a.ig_user_id))?.username ?? null,
    live: true,
    dms_live: dmsEnabled(env),
    dry_run: isDryRun(env),
    server_paused: (await stopped(env, account.ig_user_id)) !== null,
    review: await reviewCount(c),
    settings: {
      voice: parseVoice(account.voice),
      voice_default: defaultVoice(env, account.ig_user_id),
      dm_per_hour: dmLimit(env, account.ig_user_id, account.dm_per_hour),
      dm_per_hour_max: max,
      dm_footer: Boolean(account.dm_footer),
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
    sets.push("dm_per_hour = ?");
    values.push(numberIn(b.dm_per_hour, { what: "The hourly DM limit", min: 0, max: serverDmLimit(env), whole: true }));
  }
  if (b.dm_footer !== undefined) {
    sets.push("dm_footer = ?");
    values.push(bool(b.dm_footer, "dm_footer") ? 1 : 0);
  }
  if (!sets.length) throw new HttpError(400, "Nothing to save.");
  await env.DB.batch([
    env.DB.prepare(`UPDATE accounts SET ${sets.join(", ")}, updated_at = ? WHERE ig_user_id = ?`).bind(...values, Date.now(), account.ig_user_id),
    audit(env, account.ig_user_id, "creator", "settings", b),
  ]);
  return json({ ok: true });
}

function asText(v: unknown, what: string): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new HttpError(400, `${what} must be text.`);
  return v.trim();
}

interface TextRule {
  what: string;
  max: number;
  required?: boolean;
}

function text(v: unknown, { what, max, required }: TextRule): string {
  const t = asText(v, what);
  if (required && !t) throw new HttpError(400, `${what} can't be empty.`);
  if (t.length > max) throw new HttpError(400, `${what} can be at most ${max} characters (it has ${t.length}).`);
  return t;
}

interface NumberRule {
  what: string;
  min: number;
  max: number;
  whole?: boolean;
}

function numberIn(v: unknown, { what, min, max, whole }: NumberRule): number {
  const n = v as number;
  const ok = [whole ? Number.isInteger(v) : Number.isFinite(v), n >= min, n <= max].every(Boolean);
  if (!ok) throw new HttpError(400, `${what} must be a ${whole ? "whole " : ""}number from ${min} to ${max}.`);
  return n;
}

function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") throw new HttpError(400, `${what} must be true or false.`);
  return v;
}

function list(v: unknown, { what, max }: { what: string; max: number }): unknown[] {
  if (!Array.isArray(v) || v.length > max) throw new HttpError(400, `You can give up to ${max} ${what}.`);
  return v;
}

function oneOf<T extends string>(v: unknown, options: readonly T[], what: string): T {
  if (!options.includes(v as T)) throw new HttpError(400, `${what} must be one of: ${options.join(", ")}.`);
  return v as T;
}

function checkVoice(v: unknown): Voice {
  if (!v || typeof v !== "object") throw new HttpError(400, "voice must be an object.");
  const { language, forms, tone, examples } = v as Record<string, unknown>;
  return {
    language: oneOf(language, VOICE_LANGUAGES, "language"),
    forms: oneOf(forms, VOICE_FORMS, "forms"),
    tone: text(tone, { what: "The tone", max: 500, required: true }),
    examples: list(examples, { what: "example replies", max: 10 }).map(checkExample),
  };
}

function checkExample(e: unknown): Voice["examples"][number] {
  const { comment, reply } = (e ?? {}) as Record<string, unknown>;
  return {
    comment: text(comment, { what: "An example comment", max: 200, required: true }),
    reply: text(reply, { what: "An example reply", max: 120, required: true }),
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
  const at = by ? now : null;
  const [updated] = await env.DB.batch([
    env.DB.prepare(`UPDATE accounts SET paused_at = ?, paused_by = ?, pause_reason = NULL, updated_at = ? WHERE ig_user_id = ?${guard}`).bind(at, by, now, id),
    // Only what took effect.
    env.DB.prepare(
      `INSERT INTO audit_log (ig_user_id, actor, action, at)
       SELECT ig_user_id, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS BIGINT) FROM accounts WHERE ig_user_id = ? AND COALESCE(paused_at, 0) = ?`,
    ).bind(actor, by ? "pause" : "resume", now, id, at ?? 0),
  ]);
  if (!updated.meta.changes) throw new HttpError(409, "The account changed in the meantime. Please reload the page and try again.");
  log("info", by ? "dashboard.paused" : "dashboard.resumed", { ig_user_id: id, actor });
}

// ---------- reels ----------

type Counts = { comments: number; dms: number; replies: number };
type ReelWithCta = ReelRow & { cta_source: string | null };

const NO_COUNTS: Counts = { comments: 0, dms: 0, replies: 0 };

/** dm_template is what the consumer sends, so it decides whether a DM is on. */
function ctaState(r: ReelWithCta): ApiReel["cta"] {
  if (r.dm_template.trim()) return "on";
  if (!r.cta_source) return "none";
  return r.cta_source === "detected" ? "detected" : "off";
}

function reelOut(r: ReelWithCta, n: Counts = NO_COUNTS): ApiReel {
  return {
    id: r.media_id,
    title: r.title,
    caption: r.caption,
    permalink: r.permalink,
    thumbnail: r.thumbnail_url,
    posted_at: r.posted_at ?? r.created_at,
    status: r.analysis_status,
    automation_on: Boolean(r.enabled),
    cta: ctaState(r),
    comments: n.comments,
    dms: n.dms,
    replies: n.replies,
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

const ctaRow = (env: Env, mediaId: string) => env.DB.prepare("SELECT * FROM ctas WHERE media_id = ?").bind(mediaId).first<CtaRow>();

async function reelDetail(c: Ctx): Promise<ApiReelDetail> {
  const r = await ownedReel(c);
  const cta = await ctaRow(c.env, r.media_id);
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
  const out = { ...(cta ? savedCta(cta) : { ...NO_CTA, example_phrases: strings(r.keywords) }), enabled: Boolean(live) };
  return live && live !== dmText(out.dm_message, out.dm_link) ? { ...out, dm_message: live, dm_link: "" } : out;
}

const NO_CTA: ApiCta = { source: "manual", offer: "", intent: "", example_phrases: [], strict_keywords: [], dm_message: "", dm_link: "", enabled: false };

const savedCta = (c: CtaRow): ApiCta => ({
  ...NO_CTA,
  source: c.source,
  offer: c.offer ?? "",
  intent: c.intent ?? "",
  example_phrases: strings(c.example_phrases),
  strict_keywords: strings(c.strict_keywords),
  dm_message: c.dm_message ?? "",
  dm_link: c.dm_link ?? "",
});

/** The DM exactly as it is sent: the creator's words, then their link. */
export function dmText(message: string, link: string): string {
  return !link || message.includes(link) ? message : `${message}\n${link}`;
}

async function importNow(c: Ctx): Promise<Response> {
  const { server: env, account } = c; // needs the token, and adds Reels
  const now = Date.now();
  const token = isOwnAccount(env, account.ig_user_id) ? (await getTokenRecord(env))?.access_token : null;
  const found = token ? await discoverReels(env, token, now) : await importReels(env, account.ig_user_id, now);
  if (!found || found.failed) throw new HttpError(502, "We couldn't reach Instagram. Please try again in a minute.");
  return json({ added: found.added.length });
}

/** What PATCH /reels/:id may change: field → columns. */
const REEL_FIELDS: Record<string, (v: unknown) => Record<string, unknown>> = {
  automation_on: (v) => ({ enabled: bool(v, "automation_on") ? 1 : 0 }),
  reply_rate: (v) => ({ public_reply_rate: numberIn(v, { what: "reply_rate", min: 0, max: 1 }) }),
  max_thread_replies: (v) => ({ max_thread_replies: parseMaxThreadReplies(v) }),
  faq: (v) => ({ faq: text(v, { what: "The FAQ", max: 3000 }) || null }),
  // "manual" is never overwritten by an analysis.
  script: (v) => ({ script: text(v, { what: "The script", max: MAX_SCRIPT_CHARS, required: true }), script_source: "manual" }),
};

async function patchReel(c: Ctx): Promise<Response> {
  const { env, account } = c;
  const reel = await ownedReel(c);
  const b = await body(c.request);
  const given = Object.keys(REEL_FIELDS).filter((k) => b[k] !== undefined);
  if (!given.length) throw new HttpError(400, "Nothing to save.");
  const set: Record<string, unknown> = Object.assign({}, ...given.map((k) => REEL_FIELDS[k](b[k])));
  // Before saving, so that a refusal changes nothing.
  const analyse = given.includes("script") && waitsForScript(env, reel);
  if (analyse) await spendAnalysis(c);

  const columns = Object.keys(set);
  const sql = `UPDATE reels SET ${columns.map((k) => `${k} = ?`).join(", ")} WHERE media_id = ? AND ${REEL_OF}`;
  await env.DB.batch([
    env.DB.prepare(sql).bind(...Object.values(set), reel.media_id, env.IG_USER_ID, account.ig_user_id),
    audit(env, account.ig_user_id, "creator", "reel", { media_id: reel.media_id, changed: columns }),
  ]);
  resetReelCache();
  if (analyse) await analyseGivenScript(env, reel);
  return json(await reelDetail(c));
}

/** Exact keywords, one of each: "Course" and "course!" are the same comment. */
function checkKeywords(v: unknown): string[] {
  const words = list(v ?? [], { what: "exact keywords", max: 10 }).map((k) => text(k, { what: "An exact keyword", max: 60, required: true }));
  const bad = words.find((k) => !keywordForm(k));
  if (bad) throw new HttpError(400, `“${bad}” has no letters or digits, so it can't be an exact keyword.`);
  return [...new Map(words.map((k) => [keywordForm(k), k])).values()];
}

/** The checked call to action. `dm` is the text to send; with the footer on, it must leave room for it. */
function checkCta(b: Record<string, unknown>, footer: boolean) {
  const enabled = bool(b.enabled, "enabled");
  const phrases = list(b.example_phrases ?? [], { what: "example comments", max: 20 }).map((p) => text(p, { what: "An example comment", max: 60, required: true }));
  const message = text(b.dm_message, { what: "The message", max: MAX_DM_CHARS, required: enabled });
  const link = text(b.dm_link, { what: "The link", max: 500 });
  if (link && !isWebLink(link)) throw new HttpError(400, "The link must be a full address, like https://example.com/course.");
  const dm = dmText(message, link);
  const room = MAX_DM_CHARS - (footer ? FOOTER_CHARS : 0);
  if (dm.length > room) throw new HttpError(400, `The message and link together can be at most ${room} characters (they have ${dm.length}).`);
  return {
    enabled,
    offer: text(b.offer, { what: "The offer", max: 200 }),
    intent: text(b.intent, { what: "Who should get it", max: 300 }),
    phrases: JSON.stringify([...new Set(phrases)]),
    strict: JSON.stringify(checkKeywords(b.strict_keywords)),
    message,
    link,
    dm: enabled ? dm : "",
  };
}

async function saveCta(c: Ctx): Promise<Response> {
  const { env, account } = c;
  const reel = await ownedReel(c);
  const cta = checkCta(await body(c.request), Boolean(account.dm_footer));
  const orNull = [cta.offer, cta.intent, cta.phrases, cta.strict, cta.message, cta.link].map((s) => s || null);

  // The consumer sends dm_template, asks the model about the offer, and gives it the phrases as context.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO ctas (media_id, source, offer, intent, example_phrases, strict_keywords, dm_message, dm_link, enabled, updated_at)
       SELECT media_id, CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS TEXT), CAST(? AS INTEGER), CAST(? AS BIGINT)
       FROM reels WHERE media_id = ? AND ${REEL_OF}
       ON CONFLICT(media_id) DO UPDATE SET source = CASE WHEN ctas.source = 'manual' THEN 'manual' ELSE 'edited' END,
         offer = excluded.offer, intent = excluded.intent, example_phrases = excluded.example_phrases, strict_keywords = excluded.strict_keywords,
         dm_message = excluded.dm_message, dm_link = excluded.dm_link, enabled = excluded.enabled, updated_at = excluded.updated_at`,
    ).bind("manual", ...orNull, Number(cta.enabled), Date.now(), reel.media_id, env.IG_USER_ID, account.ig_user_id),
    env.DB.prepare(`UPDATE reels SET dm_template = ?, keywords = ? WHERE media_id = ? AND ${REEL_OF}`).bind(cta.dm, cta.phrases, reel.media_id, env.IG_USER_ID, account.ig_user_id),
    audit(env, account.ig_user_id, "creator", "cta", { media_id: reel.media_id, enabled: cta.enabled }),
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
type Metered = "analyses" | "tries" | "checks";
const usageDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const usedToday = async (env: Env, what: Metered, id: string) =>
  (await env.DB.prepare("SELECT used FROM daily_usage WHERE ig_user_id = ? AND what = ? AND day = ?").bind(id, what, usageDay()).first<number>("used")) ?? 0;

/** Takes one of today's, or refuses. One statement, so requests at the same time can't all pass: it bounds the Gemini bill. */
async function spend({ env, account }: Ctx, what: Metered, limit: number, refusal: string) {
  const { meta } = await env.DB.prepare(
    `INSERT INTO daily_usage (ig_user_id, what, day, used) VALUES (?, ?, ?, 1)
     ON CONFLICT(ig_user_id, what, day) DO UPDATE SET used = daily_usage.used + 1 WHERE daily_usage.used < ?`,
  )
    .bind(account.ig_user_id, what, usageDay(), limit)
    .run();
  if (!meta.changes) throw new HttpError(429, refusal);
}

const spendAnalysis = (c: Ctx) => spend(c, "analyses", ANALYSES_PER_DAY, "You've reached today's limit for analysing Reels. Please try again tomorrow.");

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

// ---------- try it ----------

async function tryIt(c: Ctx): Promise<Response> {
  const { env, server, account } = c;
  const reel = await ownedReel(c);
  const comment = text((await body(c.request)).comment, { what: "The comment", max: 500, required: true });
  if (!env.GEMINI_API_KEY) throw new HttpError(503, "Trying comments isn't set up on this server yet.");
  const acct = await loadAccount(server, account.ig_user_id); // reads the token's column, which `env` can't
  if (!acct) throw new HttpError(401, "Please sign in again.");
  await spend(c, "tries", TRIES_PER_DAY, "You've tried as many comments as you can today. Please come back tomorrow.");
  const cta = ctaOut(reel, await ctaRow(env, reel.media_id));
  const message = cta && cta.source !== "detected" ? dmText(cta.dm_message, cta.dm_link).trim() : reel.dm_template.trim();
  return json(await tryComment(env, acct, { reel, message, comment }));
}

// ---------- comments, now ----------

/**
 * Without Meta's Advanced Access no comment webhook arrives, and then only the hourly
 * sweep finds comments. This is that sweep for one Reel.
 */
async function checkComments(c: Ctx): Promise<Response> {
  const { server, account } = c; // needs the token
  const reel = await ownedReel(c);
  if (!reel.enabled) throw new HttpError(409, "This Reel isn't answering comments. Turn that on at the top of the page first.");
  const acct = await loadAccount(server, account.ig_user_id);
  if (!acct || acct.paused || (await stopped(server, account.ig_user_id))) throw new HttpError(409, "Sending is paused, so we don't look for comments now.");
  const token = await acct.token();
  if (!token) throw new HttpError(409, "We have no access to this account. Please connect it again.");
  await spend(c, "checks", CHECKS_PER_DAY, "You've checked as often as you can today. New comments are still found by themselves.");
  const found = await sweepReel(server, acct, token, reel.media_id, Date.now());
  if (found.failed === "token") throw new HttpError(409, "Instagram stopped accepting our access to your account. Please connect again.");
  // What an earlier page gave is being answered already, so say so.
  if (found.failed && !found.queued) throw new HttpError(502, "We couldn't reach Instagram. Please try again in a minute.");
  return json({ found: found.queued, no_author: found.no_author, partial: Boolean(found.failed) } satisfies ApiCheck);
}

// ---------- review ----------

/**
 * Comments that may be a request (0.50–0.80), or that the AI couldn't judge, on this
 * account's Reels, while a DM is still allowed. Not those of people who got the
 * Reel's DM since. Binds reviewBinds.
 */
const TO_REVIEW = `FROM comments c JOIN reels r ON r.media_id = c.media_id
  WHERE c.dm_status = 'review' AND c.commented_at > ? AND ${REEL_OF}
    AND NOT EXISTS (SELECT 1 FROM dm_recipients d WHERE d.media_id = c.media_id AND d.user_id = c.user_id)`;
const reviewBinds = ({ env, account }: Ctx, now: number) => [now - EXPIRE_AFTER_MS, env.IG_USER_ID, account.ig_user_id];

const reviewCount = async (c: Ctx, now = Date.now()) =>
  (await c.env.DB.prepare(`SELECT COUNT(*) AS n ${TO_REVIEW}`).bind(...reviewBinds(c, now)).first<{ n: number }>())?.n ?? 0;

type Sendable = Pick<ReelRow, "dm_template" | "enabled">;
const canSend = (env: Env, r: Sendable) => dmsEnabled(env) && Boolean(r.enabled) && r.dm_template.trim() !== "";

async function review(c: Ctx): Promise<ApiReview> {
  const now = Date.now();
  const { results } = await c.env.DB.prepare(
    `SELECT c.comment_id, c.username, c.text, c.commented_at, c.confidence, r.media_id, r.title, r.thumbnail_url, r.dm_template, r.enabled
     ${TO_REVIEW} ORDER BY c.commented_at ASC, c.comment_id ASC LIMIT ${REVIEW_PAGE}`,
  )
    .bind(...reviewBinds(c, now))
    .all<Sendable & Pick<ReelRow, "media_id" | "title" | "thumbnail_url"> & { comment_id: string; username: string | null; text: string | null; commented_at: number; confidence: number | null }>();
  return {
    comments: results.map((r) => ({
      id: r.comment_id,
      username: r.username,
      text: r.text,
      at: r.commented_at,
      confidence: r.confidence,
      hours_left: Math.max(0, Math.floor((r.commented_at + EXPIRE_AFTER_MS - now) / HOUR_MS)),
      can_send: canSend(c.env, r),
      reel: { id: r.media_id, title: r.title, thumbnail: r.thumbnail_url },
    })),
    total: results.length < REVIEW_PAGE ? results.length : await reviewCount(c, now),
  };
}

async function decideOne(c: Ctx): Promise<Response> {
  const { env, account, id } = c;
  const row = await env.DB.prepare(`SELECT r.media_id, r.dm_template, r.enabled FROM comments c JOIN reels r ON r.media_id = c.media_id WHERE c.comment_id = ? AND ${REEL_OF}`)
    .bind(id, env.IG_USER_ID, account.ig_user_id)
    .first<Sendable & { media_id: string }>();
  if (!row) throw new HttpError(404, "We can't find that comment.");
  const action = oneOf((await body(c.request)).action, ["dm", "skip"] as const, "action");
  // decideReview checks the Reel again as it saves; this is for the server's switch and a clearer answer.
  if (action === "dm" && !canSend(env, row)) throw new HttpError(409, "DMs are off for this Reel. Turn its DM and its automation on first.");
  const { queued } = await decideReview(env, id, { action });
  await audit(env, account.ig_user_id, "creator", "review", { comment_id: id, action }).run();
  const left = await review(c);
  return json(queued === false ? { ...left, delayed: true } : left);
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
    `SELECT comment_id, user_id, username, text, commented_at, label, confidence, dm_status, reply_status, reply_text
     FROM comments WHERE media_id = ? AND ${filter}${before}
     ORDER BY commented_at DESC, comment_id DESC LIMIT ${ACTIVITY_PAGE + 1}`,
  )
    .bind(reel.media_id, ...(cursor ? [at, at, cursor[2]] : []))
    .all<Omit<ApiComment, "id" | "at" | "erased"> & { comment_id: string; user_id: string; commented_at: number }>();
  const page = results.slice(0, ACTIVITY_PAGE);
  const last = page.at(-1);
  return {
    comments: page.map(({ comment_id, user_id, commented_at, ...r }) => ({ id: comment_id, at: commented_at, erased: isErased({ user_id }), ...r })),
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
  const none = { reels: 0, needs_input: 0, failed: 0 };
  const byOwner = new Map(reels.map(({ owner, ...n }) => [owner, n]));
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
        ...(byOwner.get(a.ig_user_id) ?? none),
        analyses_today: await usedToday(env, "analyses", a.ig_user_id),
      })),
    ),
    stats: {
      dms_last_hour: s.dms_last_hour,
      dms_sent: s.dms_sent,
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
