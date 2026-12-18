/**
 * Row-level security (server/migrations/006_multi_account.sql): the dashboard's database
 * shows one account's rows even to SQL that forgets to ask whose they are. Node suite only.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { tenantD1 } from "../../server/d1";
import { addReel } from "../helpers";
import { env, pool } from "./cloudflare-test";

const A = "17841400000000001";
const B = "17841400000000002";
const OWN = env.IG_USER_ID;
const as = (accountId: string) => tenantD1(pool, { accountId, ownAccountId: OWN });
const TABLES = { reels: "media_id", comments: "media_id", ctas: "media_id" };

beforeEach(async () => {
  for (const [owner, media] of [[A, "reel-a"], [B, "reel-b"], [OWN, "own-reel"]]) {
    await pool.query("INSERT INTO accounts (ig_user_id, username, access_token, connected_at, updated_at) VALUES ($1, $1, 'secret', 1, 1)", [owner]);
    await addReel(media);
    if (owner !== OWN) await pool.query("UPDATE reels SET ig_user_id = $1 WHERE media_id = $2", [owner, media]);
    await pool.query("INSERT INTO comments (comment_id, media_id, user_id, commented_at, updated_at) VALUES ($1, $2, 'u', 1, 1)", [`c-${media}`, media]);
    await pool.query("INSERT INTO ctas (media_id, source, updated_at) VALUES ($1, 'manual', 1)", [media]);
  }
});

describe("the dashboard's database", () => {
  it.each([[A, "reel-a"], [B, "reel-b"], [OWN, "own-reel"]])("shows account %s only its own rows, with no WHERE", async (id, media) => {
    for (const [table, column] of Object.entries(TABLES)) {
      const { results } = await as(id).prepare(`SELECT ${column} AS m FROM ${table}`).all();
      expect(results, table).toEqual([{ m: media }]);
    }
    expect((await as(id).prepare("SELECT ig_user_id FROM accounts").all()).results).toEqual([{ ig_user_id: id }]);
  });

  it("shows nothing when no account is set", async () => {
    expect((await as("").prepare("SELECT media_id FROM reels").all()).results).toEqual([]);
    expect((await as("").prepare("SELECT ig_user_id FROM accounts").all()).results).toEqual([]);
  });

  it("can't read tokens, KV or another schema's secrets", async () => {
    await expect(as(A).prepare("SELECT access_token FROM accounts").all()).rejects.toThrow(/permission denied/);
    await expect(as(A).prepare("SELECT * FROM kv").all()).rejects.toThrow(/permission denied/);
  });

  it("can't change, take or give away another account's rows", async () => {
    expect((await as(A).prepare("UPDATE reels SET title = 'x' WHERE media_id = 'reel-b'").run()).meta.changes).toBe(0);
    expect((await as(A).prepare("UPDATE accounts SET dm_per_hour = 1").run()).meta.changes).toBe(1);
    await expect(as(A).prepare("UPDATE reels SET ig_user_id = ?").bind(B).run()).rejects.toThrow(/row-level security/);
    await expect(as(A).prepare("INSERT INTO audit_log (ig_user_id, actor, action, at) VALUES (?, 'creator', 'x', 1)").bind(B).run()).rejects.toThrow(/row-level security/);
    await expect(as(A).prepare("DELETE FROM comments").run()).rejects.toThrow(/permission denied/);
  });

  it("leaves the pooled connections as they were, also after an error", async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => as(i % 2 ? A : B).prepare(i % 3 ? "SELECT 1 AS x" : "SELECT * FROM kv").all().catch(() => undefined)));
    const seen = await Promise.all(Array.from({ length: 10 }, () => pool.query("SELECT current_user AS who, app_account() AS account, (SELECT COUNT(*) FROM reels) AS n")));
    for (const { rows } of seen) expect(rows).toEqual([{ who: "insta_app", account: null, n: 3 }]);
  });

  it("runs a batch as one transaction for that account", async () => {
    const db = as(A);
    await expect(db.batch([db.prepare("UPDATE reels SET title = 'changed'"), db.prepare("SELECT * FROM kv")])).rejects.toThrow();
    expect(await db.prepare("SELECT title FROM reels").first("title")).toBe("Test reel");
    await expect(db.exec("SELECT 1")).rejects.toThrow(/not supported/);
  });
});
