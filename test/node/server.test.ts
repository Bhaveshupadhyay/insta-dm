/**
 * The Postgres adapters and the Node api/worker, end to end. Runs only in the
 * Node suite (vitest.node.config.ts).
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import payload from "../../fixtures/comment-webhook.json";
import { requeueQueuedReplies, startApi, startWorker } from "../../server/app";
import { toPgPlaceholders } from "../../server/d1";
import { PgKV } from "../../server/kv";
import { BOSS_SCHEMA } from "../../server/migrate";
import { overBudget, PgMessage, QUEUES, reschedule, toBatch } from "../../server/queues";
import { queueAnalysis } from "../../src/analyze";
import { addReel } from "../helpers";
import { boss, env, pool } from "./cloudflare-test";

const jobs = async (name: string) =>
  (
    await pool.query<{ data: { body: unknown; attempts: number }; delay_s: number; state: string }>(
      `SELECT data, state, EXTRACT(EPOCH FROM (start_after - created_on))::int AS delay_s
       FROM ${BOSS_SCHEMA}.job WHERE name = $1 ORDER BY created_on`,
      [name],
    )
  ).rows;

describe("toPgPlaceholders", () => {
  it("numbers ? outside strings, quoted names and comments", () => {
    expect(toPgPlaceholders("SELECT * FROM t WHERE a = ? AND b IN (?, ?)")).toBe("SELECT * FROM t WHERE a = $1 AND b IN ($2, $3)");
    expect(toPgPlaceholders("SELECT '?' , \"x?\" , ? -- why?\n , ? /* ? */")).toBe("SELECT '?' , \"x?\" , $1 -- why?\n , $2 /* ? */");
    expect(toPgPlaceholders("SELECT 'it''s ?', ?")).toBe("SELECT 'it''s ?', $1");
    expect(toPgPlaceholders('SELECT "a""?", ?')).toBe('SELECT "a""?", $1');
    expect(toPgPlaceholders("a/*x*/? '' ?")).toBe("a/*x*/$1 '' $2");
    expect(toPgPlaceholders("SELECT 1 - ?, 2/?")).toBe("SELECT 1 - $1, 2/$2");
    // Unclosed strings and comments run to the end.
    expect(toPgPlaceholders("SELECT ? /* open ?")).toBe("SELECT $1 /* open ?");
    expect(toPgPlaceholders("SELECT ?, 'open ?")).toBe("SELECT $1, 'open ?");
    expect(toPgPlaceholders("SELECT ? -- end ?")).toBe("SELECT $1 -- end ?");
  });
});

describe("D1 adapter", () => {
  it("reports changes, returns numbers for bigint and COUNT, and runs batch() as one transaction", async () => {
    await addReel("reel-a");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS t FROM reels").first<{ n: number; t: number }>();
    expect(n).toEqual({ n: 1, t: expect.any(Number) });
    const upd = await env.DB.prepare("UPDATE reels SET enabled = ? WHERE media_id = ?").bind(false, "reel-a").run();
    expect(upd.meta.changes).toBe(1);
    expect(await env.DB.prepare("SELECT enabled FROM reels").first("enabled")).toBe(0);

    await expect(
      env.DB.batch([
        env.DB.prepare("UPDATE reels SET title = 'changed'"),
        env.DB.prepare("INSERT INTO reels (media_id) VALUES ('broken')"), // NOT NULL violation
      ]),
    ).rejects.toThrow();
    expect(await env.DB.prepare("SELECT title FROM reels").first("title")).toBe("Test reel");
  });

  it("refuses undefined, as D1 does", () => {
    expect(() => env.DB.prepare("SELECT ?").bind(undefined)).toThrow(/undefined/);
  });
});

describe("KV adapter", () => {
  it("expires keys, reads JSON and lists by prefix", async () => {
    const kv = new PgKV(pool);
    await kv.put("alert_cooldown:a", "1", { expirationTtl: 60 });
    await kv.put("alert_cooldown:b", "1", { expiration: Math.floor(Date.now() / 1000) - 1 }); // already expired
    await kv.put("ig_token", JSON.stringify({ access_token: "t" }));
    expect(await kv.get("ig_token", "json")).toEqual({ access_token: "t" });
    expect(await kv.get("alert_cooldown:b")).toBeNull();
    expect((await kv.list({ prefix: "alert_cooldown:" })).keys.map((k) => k.name)).toEqual(["alert_cooldown:a"]);
    expect(await kv.purgeExpired()).toBe(1);
  });
});

describe("queue retries", () => {
  const comments = QUEUES.find((q) => q.name === "comments-in")!;

  it("re-sends a retried message with its delay and one more attempt", async () => {
    await reschedule(boss, comments, new PgMessage("m", new Date(), { comment_id: "c-1" }, 2), 300);
    const [job] = await jobs("comments-in");
    expect(job.data).toEqual({ body: { comment_id: "c-1" }, attempts: 3 });
    expect(job.delay_s).toBeGreaterThanOrEqual(299);
  });

  it("moves a message to the dead letter queue past max_retries", async () => {
    await reschedule(boss, comments, new PgMessage("m", new Date(), { comment_id: "c-2" }, comments.maxRetries + 1), 300);
    expect(await jobs("comments-in")).toEqual([]);
    expect((await jobs("comments-dlq")).map((j) => j.data)).toEqual([{ body: { comment_id: "c-2" }, attempts: 1 }]);
  });

  it("counts pg-boss's own redeliveries (a worker that died) as attempts", () => {
    const job = { id: "j", name: "comments-in", data: { body: { comment_id: "c-3" }, attempts: 2 }, retryCount: 1 };
    const [msg] = toBatch("comments-in", [job as never]).messages;
    expect(msg.attempts).toBe(3);
  });

  it("allows max_retries + 1 deliveries in all before a message goes to the dead letter queue unprocessed", () => {
    const at = (attempts: number) => new PgMessage("m", new Date(), {}, attempts);
    expect(overBudget(comments, at(comments.maxRetries + 1))).toBe(false);
    expect(overBudget(comments, at(comments.maxRetries + 2))).toBe(true);
  });

  it("sends a job that failed past pg-boss's retry limit to the dead letter queue, with its data", async () => {
    const data = { body: { comment_id: "c-4" }, attempts: 1 };
    await boss.send("comments-in", data, { retryLimit: 0 });
    const [job] = await boss.fetch("comments-in");
    await boss.fail("comments-in", job.id, { error: "worker died" });
    expect((await jobs("comments-dlq")).map((j) => j.data)).toEqual([data]);
  });
});

describe("cutover", () => {
  it("gives every reply left `queued` a VPS reply job, and nothing else", async () => {
    await addReel("reel-1");
    const row = (id: string, reply: string) =>
      env.DB.prepare(
        "INSERT INTO comments (comment_id, media_id, user_id, commented_at, dm_status, reply_status, updated_at) VALUES (?, 'reel-1', 'u', 1, 'skipped', ?, 1)",
      ).bind(id, reply).run();
    await row("c-q", "queued");
    await row("c-s", "sent");
    await row("c-d", "dry_run");
    expect(await requeueQueuedReplies(env)).toBe(1);
    const queued = await jobs("public-replies");
    expect(queued.map((j) => j.data)).toEqual([{ body: { comment_id: "c-q" }, attempts: 1 }]);
    expect(queued[0].delay_s).toBeGreaterThanOrEqual(14);
  });
});

/** Both comments stored, none mid-DM, and no comments-in job left to run. */
async function consumerDone(rows: { dm_status: string }[]): Promise<boolean> {
  const open = (await pool.query(`SELECT count(*)::int AS n FROM ${BOSS_SCHEMA}.job WHERE name = 'comments-in' AND state <> 'completed'`)).rows[0].n;
  const settled = rows.filter((r) => r.dm_status !== "sending").length;
  return settled === 2 && open === 0;
}

describe("api + worker on Postgres", () => {
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const s of stops.splice(0)) await s();
  });

  it("behind the HTTPS proxy, builds https login URLs and still reads signed bodies", async () => {
    const { server, ready } = startApi(env, 0);
    stops.push(() => new Promise((r) => server.close(() => r())));
    const base = `http://localhost:${await ready}`;
    const callback = async (headers: Record<string, string>) => {
      const res = await fetch(`${base}/auth/instagram`, { headers, redirect: "manual" });
      return new URL(new URL(res.headers.get("location")!).searchParams.get("redirect_uri")!).protocol;
    };
    expect(await callback({ "x-forwarded-proto": "https" })).toBe("https:");
    expect(await callback({})).toBe("http:");

    const body = JSON.stringify({ object: "instagram", entry: [] });
    const sig = "sha256=" + createHmac("sha256", env.IG_APP_SECRET).update(body).digest("hex");
    const headers = { "content-type": "application/json", "x-hub-signature-256": sig, "x-forwarded-proto": "https" };
    expect((await fetch(`${base}/webhook`, { method: "POST", body, headers })).status).toBe(200);
    expect((await fetch(`${base}/webhook`, { method: "POST", body: body + " ", headers })).status).toBe(401);
  });

  it("analyses a queued Reel through the pg-boss consumer", async () => {
    await addReel("reel-1");
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/reel-1?fields=")) return Response.json({ id: "reel-1", caption: "Comment COURSE" });
      const cta = { found: true, type: "comment_for_dm", offer: "course", trigger_phrases: ["COURSE"], confidence: 1 };
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: "A course", cta }) }] } }] });
    });
    stops.push(async () => spy.mockRestore());
    await env.TOKENS.put("ig_token", JSON.stringify({ access_token: "tok" }));
    const ids = await startWorker({ ...env, GEMINI_API_KEY: "k" }, boss, undefined, { cron: false });
    stops.push(async () => {
      for (const w of ids) await boss.offWork(w.name, { id: w.id, wait: true });
    });
    expect(await queueAnalysis(env, "reel-1", Date.now())).toBe(true);
    const status = async () => (await pool.query("SELECT analysis_status AS s FROM reels")).rows[0].s;
    await vi.waitUntil(async () => (await status()) === "needs_input", { timeout: 18_000, interval: 250 });
    expect((await pool.query("SELECT source, offer, enabled FROM ctas")).rows).toEqual([{ source: "detected", offer: "course", enabled: 0 }]);
  });

  it("stores each comment once when Meta delivers the webhook twice, through HTTP and the pg-boss consumer", async () => {
    await addReel("reel-1");
    const { server, ready } = startApi(env, 0);
    stops.push(() => new Promise((r) => server.close(() => r())));
    const ids = await startWorker(env, boss, undefined, { cron: false });
    stops.push(async () => {
      for (const w of ids) await boss.offWork(w.name, { id: w.id, wait: true });
    });
    const port = await ready;

    const body = JSON.stringify({ ...payload, entry: payload.entry.map((e) => ({ ...e, time: Math.floor(Date.now() / 1000) })) });
    const sig = "sha256=" + createHmac("sha256", env.IG_APP_SECRET).update(body).digest("hex");
    const post = (s: string) =>
      fetch(`http://localhost:${port}/webhook`, { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": s } });
    expect((await post(sig)).status).toBe(200);
    expect((await post(sig)).status).toBe(200);
    expect((await post("sha256=00")).status).toBe(401);
    expect((await fetch(`http://localhost:${port}/health`)).status).toBe(200);

    const deadline = Date.now() + 20_000;
    let rows: { comment_id: string; dm_status: string }[] = [];
    while (Date.now() < deadline) {
      rows = (await pool.query("SELECT comment_id, dm_status FROM comments ORDER BY comment_id")).rows;
      if (await consumerDone(rows)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    // No GEMINI_API_KEY in tests: nothing can be approved for a DM, so both wait in review.
    expect(rows).toEqual([
      { comment_id: "c-1001", dm_status: "review" },
      { comment_id: "c-1002", dm_status: "review" },
    ]);
  }, 40_000);
});
