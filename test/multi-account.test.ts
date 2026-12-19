/**
 * Two connected accounts, A and B, next to the server's own: each gets only its own
 * comments answered, with its own token, and one's trouble never stops another.
 */
import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountToken, loadAccount, pauseOnTokenError, pauseOwn, stopped } from "../src/accounts";
import { CRON_RECONCILE, reconcile, runCron, sweep } from "../src/cron";
import { recentReplies } from "../src/db";
import { importReels } from "../src/discover";
import worker from "../src/index";
import { PAUSED_KEY } from "../src/instagram";
import { getAccount } from "../src/onboarding";
import { budgetRetryDelay, dmBudgetLeft, noteUsage } from "../src/ratelimit";
import { decryptToken, encryptStoredTokens, encryptToken } from "../src/token-crypto";
import type { CommentMessage, Env, ReplyMessage } from "../src/types";
import { DEFAULT_VOICE, REPLY_RULES } from "../src/voice";
import { resetReelCache } from "../src/webhook";
import { addReel, callsTo, commentRow, gemEnv, resetDb, sign, stubFetch } from "./helpers";

const A = "17841400000000001";
const B = "17841400000000002";
const OWN = env.IG_USER_ID;
const FB = "https://graph.facebook.com/v27.0";
const TOKENS: Record<string, string> = { [A]: "token-a", [B]: "token-b", [OWN]: "own-token" };
const live = (over: Record<string, unknown> = {}) => gemEnv({ DRY_RUN: "false", ...over }) as Env;

async function addAccount(id: string, username: string) {
  await env.DB.prepare(
    `INSERT INTO accounts (ig_user_id, app_user_id, username, access_token, webhooks_subscribed, connected_at, updated_at) VALUES (?, ?, ?, ?, 1, 1000, 1000)`,
  )
    .bind(id, `app-${id}`, username, await encryptToken(env, id, TOKENS[id]))
    .run();
}

async function reelOf(owner: string | null, id: string, enabled = 1) {
  await addReel(id, enabled);
  await env.DB.prepare("UPDATE reels SET ig_user_id = ?, dm_template = ?, public_reply_rate = 1 WHERE media_id = ?").bind(owner, `DM of ${id}`, id).run();
}

const set = (id: string, column: string, value: unknown) => env.DB.prepare(`UPDATE accounts SET ${column} = ? WHERE ig_user_id = ?`).bind(value, id).run();

async function addRow(id: string, mediaId: string, over: Record<string, unknown> = {}) {
  const row = { user_id: `u-${id}`, username: "fan", text: "nice", commented_at: Date.now(), dm_status: "skipped", label: "other", reply_status: "pending", updated_at: Date.now(), ...over };
  await env.DB.prepare(`INSERT INTO comments (comment_id, media_id, ${Object.keys(row).join(", ")}) VALUES (?, ?, ${Object.keys(row).map(() => "?").join(", ")})`)
    .bind(id, mediaId, ...Object.values(row))
    .run();
}

const msgFor = (owner: string | null, id: string, mediaId: string, over: Partial<CommentMessage> = {}): CommentMessage => ({
  comment_id: id, media_id: mediaId, user_id: `u-${id}`, username: "fan", text: "link plz", ts: Date.now(), ...(owner ? { account_id: owner } : {}), ...over,
});

async function run<T>(queue: string, bodies: T[], e: Env) {
  const batch = createMessageBatch<T>(queue, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<CommentMessage | ReplyMessage>, e, ctx);
  return getQueueResult(batch, ctx);
}
const consume = (msgs: CommentMessage[], e = live()) => run("comments-in", msgs, e);
const reply = (ids: string[], e = live()) => run<ReplyMessage>("public-replies", ids.map((comment_id) => ({ comment_id })), e);

type Ig = (url: string, init?: RequestInit) => Response | undefined;
const TOKEN_ERROR = () => Response.json({ error: { message: "expired", code: 190 } }, { status: 400 });
let gemmaSays = "Haha thank you so much";

/** Instagram accepts everything unless `ig` answers; Gemma writes `gemmaSays`. */
function stub(ig: Ig = () => undefined) {
  return stubFetch((url, init) => {
    if (url.includes("generativelanguage")) return Response.json({ candidates: [{ content: { parts: [{ text: gemmaSays }] } }] });
    return ig(url, init) ?? Response.json({ id: "x", data: [] });
  });
}
type Spy = ReturnType<typeof stub>;

/** Every Instagram call as "token path": who it was made as, and to what. */
const igCalls = (spy: Spy) =>
  callsTo(spy, "https://graph.").map(([url, init]) => {
    const auth = new Headers((init as RequestInit | undefined)?.headers).get("authorization")?.replace("Bearer ", "");
    return `${auth} ${String(url).split("?")[0]}`;
  });

const entry = (id: string, commentId: string, mediaId: string, from: Record<string, string> = { id: `u-${commentId}`, username: "fan" }) => ({
  id, time: Math.floor(Date.now() / 1000), changes: [{ field: "comments", value: { id: commentId, text: "link plz", from, media: { id: mediaId } } }],
});

/** Deliver a webhook; what it queued. */
async function deliver(entries: object[], secret: string, e: Env = env) {
  const queued: CommentMessage[] = [];
  const send = vi.spyOn(env.COMMENTS_Q, "sendBatch").mockImplementation((async (m: Iterable<{ body: CommentMessage }>) => void queued.push(...[...m].map((x) => x.body))) as never);
  const body = JSON.stringify({ object: "instagram", entry: entries });
  const req = new Request("https://worker.test/webhook", { method: "POST", body, headers: { "x-hub-signature-256": await sign(body, secret) } });
  const res = await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, e, createExecutionContext());
  send.mockRestore();
  return { status: res.status, queued };
}

/** What a cron job put on the comments queue. */
async function requeued(work: () => Promise<unknown>) {
  const out: CommentMessage[] = [];
  const send = vi.spyOn(env.COMMENTS_Q, "sendBatch").mockImplementation((async (m: Iterable<{ body: CommentMessage }>) => void out.push(...[...m].map((x) => x.body))) as never);
  await work();
  send.mockRestore();
  return out;
}

beforeEach(async () => {
  await resetDb();
  for (const t of ["accounts", "audit_log"]) await env.DB.prepare(`DELETE FROM ${t}`).run();
  for (const id of [A, B]) await env.TOKENS.delete(`ig_usage_high:${id}`);
  resetReelCache();
  gemmaSays = "Haha thank you so much";
  await env.TOKENS.put("ig_token", TOKENS[OWN]);
  await addAccount(A, "user.a");
  await addAccount(B, "user.b");
  await reelOf(A, "reel-a");
  await reelOf(B, "reel-b");
  await reelOf(null, "own-reel");
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => void vi.restoreAllMocks());

describe("webhook", () => {
  const login = env.LOGIN_APP_SECRET!;

  it("routes each entry to the account it names", async () => {
    const { queued } = await deliver([entry(A, "ca", "reel-a"), entry(B, "cb", "reel-b")], login);
    expect(queued.map((m) => [m.comment_id, m.account_id])).toEqual([["ca", A], ["cb", B]]);
  });

  it("queues our own account's comments as before, with no account on them", async () => {
    const { queued } = await deliver([entry(OWN, "co", "own-reel")], env.IG_APP_SECRET);
    expect(queued).toHaveLength(1);
    expect(queued[0]).not.toHaveProperty("account_id");
  });

  it("believes each app about its own accounts only", async () => {
    expect((await deliver([entry(A, "ca", "reel-a")], env.IG_APP_SECRET)).queued).toEqual([]);
    expect((await deliver([entry(OWN, "co", "own-reel")], login)).queued).toEqual([]);
    expect((await deliver([entry(A, "ca", "reel-a")], "someone-else")).status).toBe(401);
  });

  it("drops an account that isn't connected, another account's Reel, one with automation off, and the creator's own comment", async () => {
    await reelOf(A, "reel-off", 0);
    const { status, queued } = await deliver(
      [entry("17841400000000009", "c1", "reel-a"), entry(A, "c3", "reel-off"), entry(A, "c4", "reel-a", { id: A }), entry(A, "c5", "reel-a", { id: "scoped", username: "User.A" })],
      login,
    );
    expect(status).toBe(200);
    expect(queued).toEqual([]);
    // B's Reel under A's entry: looked up as A, and never stored or answered.
    const spy = stub();
    const wrong = await deliver([entry(A, "c2", "reel-b")], login);
    await consume(wrong.queued);
    expect(await commentRow("c2")).toBeNull();
    expect(igCalls(spy)).toEqual([]);
  });

  it("refuses Makable DM's signature when that app isn't set up", async () => {
    expect((await deliver([entry(A, "ca", "reel-a")], login, { ...env, LOGIN_APP_SECRET: "" } as Env)).status).toBe(401);
  });
});

describe("answering", () => {
  it("takes each account's comment from webhook to DM and public reply with its own token", async () => {
    const spy = stub();
    const { queued } = await deliver([entry(A, "ca", "reel-a"), entry(B, "cb", "reel-b")], env.LOGIN_APP_SECRET!);
    await consume([...queued, msgFor(null, "co", "own-reel")]);
    await reply(["ca", "cb", "co"]);
    const own = `https://graph.instagram.com/${env.IG_API_VERSION}`;
    expect(igCalls(spy).sort()).toEqual(
      [
        `token-a ${FB}/${A}/messages`,
        `token-b ${FB}/${B}/messages`,
        `own-token ${own}/${OWN}/messages`,
        `token-a ${FB}/ca/replies`,
        `token-b ${FB}/cb/replies`,
        `own-token ${own}/co/replies`,
      ].sort(),
    );
    const sent = (text: string) => `${text}\n\nSent automatically`;
    const dms = callsTo(spy, "/messages").map((c) => JSON.parse((c[1] as RequestInit).body as string));
    expect(dms.map((d) => [d.recipient.comment_id, d.message.text])).toEqual([["ca", sent("DM of reel-a")], ["cb", sent("DM of reel-b")], ["co", sent("DM of own-reel")]]);
    for (const id of ["ca", "cb", "co"]) expect(await commentRow(id)).toMatchObject({ dm_status: "sent", reply_status: "sent" });
  });

  it("reads a thread with the owner's token", async () => {
    const spy = stub(() => TOKEN_ERROR());
    await addRow("ca", "reel-a", { parent_id: "root", reply_status: "queued" });
    await reply(["ca"]);
    expect(igCalls(spy).length).toBeGreaterThan(0);
    expect(igCalls(spy).every((c) => c.startsWith(`token-a ${FB}/root`))).toBe(true);
  });

  it("writes in the owner's voice, without our own account's rules or replies", async () => {
    await set(B, "voice", JSON.stringify({ ...DEFAULT_VOICE, tone: "I am a chef" }));
    await addRow("old-a", "reel-a", { reply_status: "sent", reply_text: "reply of a" });
    await addRow("old-own", "own-reel", { reply_status: "sent", reply_text: "reply of ours" });
    const spy = stub();
    for (const [id, media] of [["ca", "reel-a"], ["cb", "reel-b"], ["co", "own-reel"]]) await addRow(id, media, { reply_status: "queued" });
    await reply(["ca", "cb", "co"]);
    const [a, b, own] = callsTo(spy, "generativelanguage").map((c) => JSON.stringify(JSON.parse((c[1] as RequestInit).body as string)));
    const rule = JSON.stringify(REPLY_RULES[0]).slice(1, -1);
    expect(own).toContain(rule);
    for (const other of [a, b]) expect(other).not.toContain(rule);
    expect(b).toContain("I am a chef");
    expect(a).not.toContain("I am a chef");
    expect(await recentReplies(env, A, 20)).not.toContain("reply of ours");
    expect(await recentReplies(env, OWN, 20)).not.toContain("reply of a");
  });

  it("likes comments on our own Reels only", async () => {
    const likes = async (msg: CommentMessage) => {
      const send = vi.spyOn(env.REPLIES_Q, "send").mockResolvedValue(undefined as never);
      stub();
      await consume([msg], live({ LIKES_ENABLED: "true" }));
      const n = send.mock.calls.filter((c) => (c[0] as ReplyMessage).action === "like").length;
      send.mockRestore();
      return n;
    };
    expect(await likes(msgFor(A, "ca", "reel-a"))).toBe(0);
    expect((await commentRow("ca"))?.dm_status).toBe("sent");
    expect(await likes(msgFor(null, "co", "own-reel"))).toBe(1);
  });

  it("stores nothing once the creator has disconnected", async () => {
    await env.DB.prepare("DELETE FROM accounts WHERE ig_user_id = ?").bind(A).run();
    const spy = stub();
    const { explicitAcks } = await consume([msgFor(A, "ca", "reel-a")]);
    expect(explicitAcks).toEqual(["m0"]);
    expect(await commentRow("ca")).toBeNull();
    await addRow("cq", "reel-a", { reply_status: "queued" });
    await reply(["cq"]);
    expect(igCalls(spy)).toEqual([]);
  });

  it("looks a new Reel up with the owner's token, adds it switched off, and keeps no comment", async () => {
    const spy = stub((url) => (url.includes("/new-reel") ? Response.json({ id: "new-reel", media_product_type: "REELS", timestamp: new Date().toISOString() }) : undefined));
    const { queued } = await deliver([entry(A, "cn", "new-reel")], env.LOGIN_APP_SECRET!);
    await consume(queued);
    expect(igCalls(spy)).toEqual([`token-a ${FB}/new-reel`]);
    expect(await env.DB.prepare("SELECT ig_user_id, enabled FROM reels WHERE media_id = 'new-reel'").first()).toEqual({ ig_user_id: A, enabled: 0 });
    expect(await commentRow("cn")).toBeNull();
  });
});

describe("limits", () => {
  const sent = (id: string, media: string) => addRow(id, media, { dm_status: "sent", dm_sent_at: Date.now() });

  it("counts each account's DMs against its own limit", async () => {
    await set(A, "dm_per_hour", 1);
    await sent("old", "reel-a");
    const spy = stub();
    const res = await consume([msgFor(A, "ca", "reel-a"), msgFor(B, "cb", "reel-b"), msgFor(null, "co", "own-reel")]);
    expect(res.retryMessages).toEqual([]); // waits as pending, for the reconciler
    expect(await commentRow("ca")).toMatchObject({ dm_status: "pending", last_error: "budget_exhausted" });
    expect(await commentRow("cb")).toMatchObject({ dm_status: "sent" });
    expect(await commentRow("co")).toMatchObject({ dm_status: "sent" });
    expect(igCalls(spy).some((c) => c.startsWith("token-a"))).toBe(false);
  });

  it("gives connected accounts 200 an hour, never more than the server's limit", async () => {
    const left = (id: string, max: string) => dmBudgetLeft({ ...env, DM_PER_HOUR: max } as Env, Date.now(), id);
    expect([await left(A, "600"), await left(OWN, "600"), await left(A, "100")]).toEqual([200, 600, 100]);
    await set(A, "dm_per_hour", 500);
    expect([await left(A, "600"), await left(A, "300"), await left(B, "600")]).toEqual([500, 300, 200]);
  });

  it("keeps Meta's usage warning to the account it is about", async () => {
    await noteUsage(env, A, 95);
    expect([await budgetRetryDelay(env, A), await budgetRetryDelay(env, B), await budgetRetryDelay(env, OWN)]).toEqual([600, 300, 300]);
  });

  it("requeues each account's waiting comments, up to its own room", async () => {
    const old = { dm_status: "pending", updated_at: Date.now() - 60 * 60_000 };
    await set(A, "dm_per_hour", 1);
    for (const [id, media] of [["a1", "reel-a"], ["a2", "reel-a"], ["b1", "reel-b"], ["b2", "reel-b"], ["o1", "own-reel"]]) await addRow(id, media, old);
    const out = await requeued(() => reconcile(env, Date.now()));
    const of = (id?: string) => out.filter((m) => m.account_id === id).length;
    expect([of(A), of(B), of(undefined)]).toEqual([1, 2, 1]);
  });
});

describe("pauses and token errors", () => {
  const three = () => [msgFor(A, "ca", "reel-a"), msgFor(B, "cb", "reel-b"), msgFor(null, "co", "own-reel")];
  const statuses = async () => Promise.all(["ca", "cb", "co"].map(async (id) => (await commentRow(id))?.dm_status));
  /** Instagram refuses this account's token, whatever is asked. */
  const refuse = (id: string): Ig => (_url, init) => (new Headers(init?.headers).get("authorization") === `Bearer ${TOKENS[id]}` ? TOKEN_ERROR() : undefined);

  it("a creator's pause stops that creator only", async () => {
    await set(A, "paused_at", 1);
    stub();
    await consume(three());
    expect(await statuses()).toEqual(["pending", "sent", "sent"]);
  });

  it("a refused token on a DM pauses that account only", async () => {
    stub(refuse(A));
    await consume(three());
    expect(await statuses()).toEqual(["pending", "sent", "sent"]);
    expect(await getAccount(env, A)).toMatchObject({ paused_by: "token", pause_reason: "auth:190" });
    expect(await getAccount(env, B)).toMatchObject({ paused_at: null });
    expect(await env.TOKENS.get(PAUSED_KEY)).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM dm_recipients WHERE media_id = 'reel-a'").first("n")).toBe(0);
  });

  it("a missing permission does the same", async () => {
    stub((url) => (url.includes(`/${A}/messages`) ? Response.json({ error: { message: "no", code: 10 } }, { status: 403 }) : undefined));
    await consume(three());
    expect(await statuses()).toEqual(["pending", "sent", "sent"]);
    expect(await getAccount(env, A)).toMatchObject({ paused_by: "token" });
  });

  it.each([["posting a reply", null], ["reading a thread", "root"]])("a refused token on %s pauses that account only", async (_, parent_id) => {
    stub(refuse(A));
    await addRow("ca", "reel-a", { reply_status: "queued", parent_id });
    await addRow("cb", "reel-b", { reply_status: "queued" });
    await addRow("co", "own-reel", { reply_status: "queued" });
    await reply(["ca", "cb", "co"]);
    expect((await getAccount(env, A))?.paused_by).toBe("token");
    expect((await getAccount(env, B))?.paused_by).toBeNull();
    expect(await commentRow("cb")).toMatchObject({ reply_status: "sent" });
    expect(await commentRow("co")).toMatchObject({ reply_status: "sent" });
  });

  it("our own refused token stops us, not the creators", async () => {
    stub(refuse(OWN));
    const res = await consume([msgFor(null, "co", "own-reel"), msgFor(A, "ca", "reel-a"), msgFor(B, "cb", "reel-b")]);
    expect(await statuses()).toEqual(["sent", "sent", "pending"]);
    expect(res.retryMessages.map((m) => m.msgId)).toEqual(["m0"]); // held by its message, as it always was
    expect(await stopped(env, OWN)).not.toBeNull();
    expect(await stopped(env, A)).toBeNull();
  });

  it("the kill switch stops everyone, and no token error replaces it", async () => {
    await env.TOKENS.put(PAUSED_KEY, "by hand");
    await pauseOwn(env, "auth:190", Date.now());
    expect(await env.TOKENS.get(PAUSED_KEY)).toBe("by hand");
    const spy = stub();
    await consume(three());
    await addRow("cq", "reel-b", { reply_status: "queued" });
    await reply(["cq"]);
    expect(await statuses()).toEqual(["pending", "pending", "pending"]);
    expect(igCalls(spy)).toEqual([]);
    expect(await requeued(() => sweep(env, Date.now()))).toEqual([]);
    expect(igCalls(spy)).toEqual([]);
  });

  it("an error with an old token doesn't pause an account that connected again since", async () => {
    const before = (await loadAccount(env, A))!;
    await set(A, "access_token", await encryptToken(env, A, "token-a2"));
    await pauseOnTokenError(env, before, "auth:190", Date.now(), { event: "e", text: "t" });
    expect((await getAccount(env, A))?.paused_at).toBeNull();
  });

  it("keeps the creator's pause when the token fails too", async () => {
    await env.DB.prepare("UPDATE accounts SET paused_at = 5, paused_by = 'creator' WHERE ig_user_id = ?").bind(A).run();
    await pauseOnTokenError(env, (await loadAccount(env, A))!, "auth:190", Date.now(), { event: "e", text: "t" });
    expect(await getAccount(env, A)).toMatchObject({ paused_at: 5, paused_by: "creator" });
  });

  it("a wrong TOKEN_ENC_KEY pauses nobody and sends nothing for them", async () => {
    const spy = stub();
    const res = await consume(three(), live({ TOKEN_ENC_KEY: btoa("x".repeat(32)) }));
    expect(await statuses()).toEqual(["pending", "pending", "sent"]);
    expect(res.retryMessages).toHaveLength(2);
    expect((await getAccount(env, A))?.paused_at).toBeNull();
    expect(igCalls(spy)).toEqual([expect.stringMatching(/^own-token /)]);
  });

  it("finding Reels with a refused token pauses that account only", async () => {
    stub(refuse(A));
    await importReels(env, A, Date.now());
    await importReels(env, B, Date.now());
    expect((await getAccount(env, A))?.paused_by).toBe("token");
    expect((await getAccount(env, B))?.paused_at).toBeNull();
  });
});

describe("sweep", () => {
  const comments: Ig = (url) => {
    const media = url.match(/\/(reel-a|reel-b|own-reel)\/comments/)?.[1];
    const one = (id: string, username: string) => ({ id, text: "hi", from: { id: `u-${id}`, username }, timestamp: new Date().toISOString() });
    return media ? Response.json({ data: [one(`c-${media}`, "fan"), one(`mine-${media}`, "user.a")] }) : undefined;
  };

  it("reads each account's Reels with its own token", async () => {
    const spy = stub(comments);
    const out = await requeued(() => sweep(env, Date.now()));
    const reads = igCalls(spy).filter((c) => c.endsWith("/comments"));
    expect(reads.map((c) => `${c.split(" ")[0]} ${c.split("/").at(-2)}`).sort()).toEqual(["own-token own-reel", "token-a reel-a", "token-b reel-b"]);
    expect(out.find((m) => m.comment_id === "c-reel-a")?.account_id).toBe(A);
    expect(out.find((m) => m.comment_id === "c-reel-b")?.account_id).toBe(B);
    expect(out.find((m) => m.comment_id === "c-own-reel")).not.toHaveProperty("account_id");
    expect(out.some((m) => m.comment_id === "mine-reel-a")).toBe(false); // the creator's own comment
  });

  it("goes on when one account's token is refused, and when our own is", async () => {
    stub((url, init) => (new Headers(init?.headers).get("authorization") === "Bearer token-b" ? comments(url) : TOKEN_ERROR()));
    const out = await requeued(() => sweep(env, Date.now()));
    expect(new Set(out.map((m) => m.account_id))).toEqual(new Set([B]));
    expect((await getAccount(env, A))?.paused_by).toBe("token");
    expect((await getAccount(env, B))?.paused_at).toBeNull();
    expect(await stopped(env, B)).toBeNull();
  });
});

describe("stored tokens", () => {
  it("are encrypted for one account: no other row, and no other key, opens them", async () => {
    const stored = (await getAccount(env, A))!.access_token;
    expect(stored).toMatch(/^enc:v1:/);
    expect(stored).not.toContain("token-a");
    expect(await accountToken(env, A)).toBe("token-a");
    await expect(decryptToken(env, B, stored)).rejects.toThrow(/can't be decrypted/);
    await expect(decryptToken({ ...env, TOKEN_ENC_KEY: btoa("x".repeat(32)) } as Env, A, stored)).rejects.toThrow(/can't be decrypted/);
    expect(await encryptToken(env, A, "token-a")).not.toBe(stored); // a fresh IV each time
  });

  it("saved before there was a key still work, and the reconciler encrypts them", async () => {
    await set(A, "access_token", "plain-token");
    expect(await accountToken(env, A)).toBe("plain-token");
    expect(await encryptStoredTokens({ ...env, TOKEN_ENC_KEY: "" } as Env)).toBe(0);
    stub();
    await runCron(CRON_RECONCILE, env, Date.now());
    expect((await getAccount(env, A))!.access_token).toMatch(/^enc:v1:/);
    expect(await accountToken(env, A)).toBe("plain-token");
  });
});
