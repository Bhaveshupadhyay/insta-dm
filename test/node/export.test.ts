/** scripts/export-vps-to-d1.mjs: its SQL, applied to SQLite with the Worker's schema. Runs only in the Node suite. */
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "./cloudflare-test";
import { runScript } from "./script";

const OWN = "17840000000000000";
const CUTOVER = 1000;
let d1: DatabaseSync;

beforeEach(() => {
  d1 = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").sort()) d1.exec(readFileSync(`migrations/${file}`, "utf8"));
});

/** The state at cutover, the same on both sides: creators a and b, and the server's own account. */
const SAME = `
  INSERT INTO accounts (ig_user_id, username, access_token, connected_at, updated_at) VALUES ('a', 'a', 'token-a', 1, 1), ('b', 'b', 'token-b', 1, 1), ('${OWN}', 'own', 'token-own', 1, 1);
  INSERT INTO reels (media_id, title, keywords, dm_template, created_at, ig_user_id, enabled) VALUES ('ra', 'It''s', '[]', '', 1, 'a', 1), ('rb', 'B', '[]', '', 1, 'b', 1), ('own', 'Own', '[]', '', 1, NULL, 1);
  INSERT INTO ctas (media_id, source, updated_at) VALUES ('ra', 'edited', 1), ('rb', 'edited', 1), ('own', 'edited', 1);
  INSERT INTO comments (comment_id, media_id, user_id, commented_at, updated_at) VALUES ('ca', 'ra', 'u', 1, 1), ('cb', 'rb', 'u', 1, 1), ('co', 'own', 'u', 1, 1);
  INSERT INTO threads (root_comment_id, media_id, summary, summary_through, summarized_count, updated_at) VALUES ('ta', 'ra', 's', 1, 1, 1), ('tb', 'rb', 's', 1, 1, 1), ('to', 'own', 's', 1, 1, 1);
  INSERT INTO dm_recipients (media_id, user_id, comment_id, sent_at) VALUES ('ra', 'u', 'ca', 1), ('rb', 'u', 'cb', 1), ('own', 'u', 'co', 1);
  INSERT INTO audit_log (ig_user_id, actor, action, at) VALUES ('b', 'creator', 'pause', 1);`;

async function rollback() {
  const { stdout } = await runScript("export-vps-to-d1.mjs", String(CUTOVER));
  expect(stdout.endsWith("\n-- end\n")).toBe(true);
  d1.exec(stdout);
  d1.exec(stdout); // safe to apply twice
}
const column = (sql: string) => d1.prepare(sql).all().map((r) => Object.values(r)[0]);

describe("export-vps-to-d1.mjs", () => {
  beforeEach(async () => {
    d1.exec(SAME);
    await pool.query(SAME);
  });

  it("removes from D1 what creators deleted on the VPS, tokens included, and keeps the rest", async () => {
    for (const table of ["comments", "threads", "dm_recipients", "ctas", "reels"]) await pool.query(`DELETE FROM ${table} WHERE media_id = 'rb'`);
    await pool.query("DELETE FROM accounts WHERE ig_user_id <> 'a'");
    await pool.query("DELETE FROM audit_log");
    await rollback();
    expect(column("SELECT access_token FROM accounts")).toEqual(["token-a"]);
    for (const table of ["comments", "threads", "dm_recipients", "ctas", "reels"]) expect(column(`SELECT media_id FROM ${table} ORDER BY 1`), table).toEqual(["own", "ra"]);
    expect(column("SELECT title FROM reels WHERE media_id = 'ra'")).toEqual(["It's"]);
    expect(column("SELECT COUNT(*) FROM audit_log")).toEqual([0]);
  });

  it("takes pauses, settings and new connections from the VPS, the log in its order", async () => {
    await pool.query("UPDATE accounts SET paused_at = 5, paused_by = 'creator' WHERE ig_user_id = 'a'");
    await pool.query("UPDATE accounts SET access_token = 'new', connected_at = 2 WHERE ig_user_id = 'b'");
    await pool.query("UPDATE reels SET enabled = 0 WHERE media_id = 'own'");
    await pool.query("INSERT INTO audit_log (ig_user_id, actor, action, at) VALUES ('a', 'creator', 'pause', 5)");
    await rollback();
    expect(column("SELECT paused_by FROM accounts WHERE ig_user_id = 'a'")).toEqual(["creator"]);
    expect(column("SELECT access_token FROM accounts WHERE ig_user_id = 'b'")).toEqual(["new"]);
    expect(column("SELECT enabled FROM reels WHERE media_id = 'own'")).toEqual([0]);
    expect(column("SELECT ig_user_id FROM audit_log ORDER BY id")).toEqual(["b", "a"]);
  });

  it("brings the own account's sends since cutover, and settles one cut off mid-send", async () => {
    d1.exec("UPDATE comments SET updated_at = 5000 WHERE comment_id = 'co'"); // the Worker's dry run was later
    await pool.query("UPDATE comments SET dm_status = 'sent', updated_at = 2000 WHERE comment_id = 'co'");
    await pool.query("INSERT INTO comments (comment_id, media_id, user_id, commented_at, updated_at, dm_status) VALUES ('c2', 'own', 'u2', 2000, 2000, 'sending')");
    await rollback();
    expect(column("SELECT dm_status FROM comments WHERE media_id = 'own' ORDER BY comment_id")).toEqual(["failed", "sent"]);
  });
});
