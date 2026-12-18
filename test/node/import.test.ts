/** scripts/import-d1.mjs on the test database. Runs only in the Node suite. */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownSettings } from "../../src/accounts";
import { addReel } from "../helpers";
import { env, pool } from "./cloudflare-test";

type Rows = Record<string, unknown>[];
type Export = Record<"reels" | "comments" | "dm_recipients" | "threads" | "dead_letters" | "accounts" | "ctas" | "audit_log", Rows>;

const A = "17841400000000001";
const B = "17841400000000002";
const OWN = env.IG_USER_ID;
let dir: string;

beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "import-d1-"))));
afterEach(() => rmSync(dir, { recursive: true }));

const account = (id: unknown) => ({ ig_user_id: id, username: "u", access_token: "t", connected_at: 1, updated_at: 1 });
const reel = (id: unknown, owner: unknown) => ({ media_id: id, keywords: "[]", dm_template: "", created_at: 1, ig_user_id: owner });
const comment = (id: unknown, media: unknown) => ({ comment_id: id, media_id: media, user_id: "u1", commented_at: 1, updated_at: 1 });
const log = (id: unknown, action: unknown, detail: unknown) => ({ id, ig_user_id: OWN, actor: "operator", action, detail, at: 1 });

async function importD1(tables: Partial<Export>, ...args: string[]) {
  const all: Export = { reels: [], comments: [], dm_recipients: [], threads: [], dead_letters: [], accounts: [], ctas: [], audit_log: [], ...tables };
  for (const [table, results] of Object.entries(all)) writeFileSync(join(dir, `${table}.json`), JSON.stringify([{ results, success: true }]));
  return run(...args);
}

function run(...args: string[]) {
  const url = new URL(process.env.TEST_PG_ADMIN_URL!);
  url.pathname = "/insta_test";
  url.username = "insta_migrator";
  url.password = process.env.TEST_MIGRATOR_PASSWORD ?? "devmig";
  return promisify(execFile)(process.execPath, ["scripts/import-d1.mjs", ...args, dir], { env: { ...process.env, MIGRATOR_DATABASE_URL: url.toString() } });
}

const ids = async (sql: string) => (await pool.query({ text: sql, rowMode: "array" })).rows.flat();

/** What the first import brought: two creators and the server's own account. */
const first: Partial<Export> = {
  accounts: [account(A), account(B), account(OWN)],
  reels: [reel("a1", A), reel("a2", A), reel("b1", B), reel("own", null)],
  comments: [comment("c-a1", "a1"), comment("c-b1", "b1"), comment("c-own", "own")],
  dm_recipients: ["a1", "b1", "own"].map((media_id) => ({ media_id, user_id: "u1", comment_id: "c", sent_at: 1 })),
  threads: ["a1", "b1", "own"].map((media_id) => ({ root_comment_id: `t-${media_id}`, media_id, summary: "s", summary_through: 1, summarized_count: 1, updated_at: 1 })),
  ctas: ["a1", "b1", "own"].map((media_id) => ({ media_id, enabled: 1, source: "edited", updated_at: 1 })),
};

describe("import-d1.mjs --refresh", () => {
  it("removes what creators deleted on the Worker, and keeps the own account's rows", async () => {
    await importD1(first);
    await addReel("own-vps"); // only on the VPS
    // B disconnected, A's a2 is gone, and the own account was disconnected.
    const only = (rows: Rows) => rows.filter((r) => r.media_id === "a1");
    await importD1(
      { accounts: [account(A)], reels: [reel("a1", A)], comments: [comment("c-a1", "a1")], dm_recipients: only(first.dm_recipients!), threads: only(first.threads!), ctas: only(first.ctas!) },
      "--refresh",
    );
    expect(await ids("SELECT ig_user_id FROM accounts")).toEqual([A]);
    expect(await ids("SELECT media_id FROM reels ORDER BY 1")).toEqual(["a1", "own", "own-vps"]);
    expect(await ids("SELECT comment_id FROM comments ORDER BY 1")).toEqual(["c-a1", "c-own"]);
    for (const table of ["dm_recipients", "threads", "ctas"]) expect(await ids(`SELECT media_id FROM ${table} ORDER BY 1`), table).toEqual(["a1", "own"]);
  });

  it("takes the pause of the disconnected own account from the Worker", async () => {
    const paused = log(1, "disconnected", '"creator:1"');
    const again = log(2, "disconnected", '"creator:2"');
    const resumed = log(3, "resume", '"creator:2"');
    await importD1({ audit_log: [paused] });
    expect((await ownSettings(env)).paused).toBe(true);
    await pool.query("INSERT INTO audit_log (ig_user_id, actor, action, detail, at) VALUES ($1, 'operator', 'resume', '\"creator:1\"', 2)", [OWN]);
    expect((await ownSettings(env)).paused).toBe(false);
    await importD1({ audit_log: [again, paused] }, "--refresh");
    expect((await ownSettings(env)).paused).toBe(true);
    await importD1({ audit_log: [resumed, again, paused] }, "--refresh");
    expect((await ownSettings(env)).paused).toBe(false);
    expect(await ids("SELECT COUNT(*) FROM audit_log")).toEqual([3]);
  });

  it("changes nothing when a file of the export is missing or broken", async () => {
    await importD1(first);
    rmSync(join(dir, "ctas.json"));
    await expect(run("--refresh")).rejects.toThrow("ctas.json is missing");
    writeFileSync(join(dir, "ctas.json"), JSON.stringify([{ error: "no such table" }]));
    await expect(run("--refresh")).rejects.toThrow("not a D1 export");
    expect(await ids("SELECT COUNT(*) FROM accounts")).toEqual([3]);
  });
});

it("import-d1.mjs without --refresh only adds", async () => {
  await importD1(first);
  await importD1({ accounts: [account("17841400000000003")] });
  expect(await ids("SELECT COUNT(*) FROM accounts")).toEqual([4]);
  expect(await ids("SELECT COUNT(*) FROM reels")).toEqual([4]);
});
