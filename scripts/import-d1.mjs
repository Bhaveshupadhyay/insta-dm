#!/usr/bin/env node
/**
 * Load the JSON from scripts/export-d1.sh into Postgres. Safe to run again.
 *
 * Default: rows already in Postgres are kept as they are (ON CONFLICT DO NOTHING).
 * Used before the shadow run.
 *
 * --refresh, at cutover (docs/VPS_RUNBOOK.md, section 7), and never once the VPS has
 * started posting: the Worker is the source of truth.
 * - A row it also has is overwritten with its version: its settings (a Reel disabled
 *   since the first import) and its real sent/dry-run states win over the shadow run's.
 * - Rows it doesn't have are removed if a disconnect would remove them: accounts, and
 *   the Reels of connected accounts with their data. So what a creator had deleted
 *   there doesn't stay here.
 * - audit_log becomes a copy of the Worker's. It holds the pause of the server's own
 *   account while that is disconnected, so the Worker's pause or resume counts.
 * - Other rows only on the VPS are kept: the own account's data, and dead_letters.
 * Every table's file must be there, so that a broken export can't remove anything.
 *
 * dead_letters and audit_log are logs, and both databases number their rows from 1,
 * so the same id can be two different events. Their D1 ids are dropped: a row is
 * added under a new id unless the same event (LOG_KEYS) is already there.
 *
 * On the VPS, from deploy/ (the migrate service connects as the schema owner):
 *   docker compose run --rm --no-deps -v "$PWD/../d1-export:/import:ro" migrate node scripts/import-d1.mjs [--refresh] /import
 *
 * Only columns that exist in Postgres are copied.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const args = process.argv.slice(2);
const refresh = args.includes("--refresh");
const dir = args.find((a) => !a.startsWith("--"));
if (!dir) {
  console.error("usage: import-d1.mjs [--refresh] <dir>");
  process.exit(2);
}
const TABLES = ["reels", "comments", "dm_recipients", "threads", "dead_letters", "accounts", "ctas", "audit_log"];
/** Logs, and the columns that tell whether two rows are the same event. */
const LOG_KEYS = {
  dead_letters: ["queue", "comment_id", "body", "received_at"],
  audit_log: ["ig_user_id", "actor", "action", "detail", "at"],
};

const OF_CONNECTED = "media_id IN (SELECT media_id FROM reels WHERE ig_user_id IS NOT NULL)";
/** What --refresh removes when the Worker doesn't have it: table, its key, which rows. The Reels decide, so they come after their data. */
const REMOVABLE = [
  ["comments", ["comment_id"], OF_CONNECTED],
  ["dm_recipients", ["media_id", "user_id"], OF_CONNECTED],
  ["threads", ["root_comment_id"], OF_CONNECTED],
  ["ctas", ["media_id"], OF_CONNECTED],
  ["reels", ["media_id"], "ig_user_id IS NOT NULL"], // NULL: the server's own account
  ["accounts", ["ig_user_id"], "TRUE"],
];

/** The table's rows in the export; null if there is no file. */
function readTable(table) {
  const file = join(dir, `${table}.json`);
  if (!existsSync(file)) {
    if (refresh) throw new Error(`${table}.json is missing: --refresh needs the whole export`);
    return null;
  }
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const parts = Array.isArray(raw) ? raw : [raw];
  if (!parts.length || !parts.every((p) => Array.isArray(p?.results))) throw new Error(`${table}.json is not a D1 export`);
  return parts.flatMap((p) => p.results);
}

async function removeDeleted(tables) {
  for (const [table, key, which] of REMOVABLE) {
    const params = key.map((k) => tables.get(table).map((r) => r[k]));
    const { rowCount } = await client.query(
      `DELETE FROM ${table} t WHERE ${which} AND NOT EXISTS (
         SELECT 1 FROM unnest(${key.map((_, i) => `$${i + 1}::text[]`).join(", ")}) AS d1(${key.map((_, i) => `k${i}`).join(", ")})
         WHERE ${key.map((k, i) => `d1.k${i} = t.${k}`).join(" AND ")})`,
      params,
    );
    if (rowCount) console.log(`${table}: ${rowCount} removed, the Worker no longer has them`);
  }
  await client.query("DELETE FROM audit_log");
}

/** What to do when the row exists: keep it, or (with --refresh) take the Worker's values. */
function onConflict(table, keys) {
  if (!refresh) return "ON CONFLICT DO NOTHING";
  const set = keys.map((k) => `"${k}" = excluded."${k}"`).join(", ");
  // Every table here has a single primary key, named <table>_pkey by default.
  return `ON CONFLICT ON CONSTRAINT ${table}_pkey DO UPDATE SET ${set}`;
}

/** types: column → Postgres type. */
function insertSql(table, keys, types) {
  const columns = keys.map((k) => `"${k}"`).join(", ");
  const values = keys.map((k, i) => `$${i + 1}::${types.get(k)}`);
  const same = LOG_KEYS[table];
  if (!same) return `INSERT INTO ${table} (${columns}) VALUES (${values.join(", ")}) ${onConflict(table, keys)}`;
  const match = same.filter((k) => keys.includes(k)).map((k) => `"${k}" IS NOT DISTINCT FROM ${values[keys.indexOf(k)]}`);
  return `INSERT INTO ${table} (${columns}) SELECT ${values.join(", ")} WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE ${match.join(" AND ")})`;
}

const tables = new Map(TABLES.map((table) => [table, readTable(table)]));
const client = new pg.Client({ connectionString: process.env.MIGRATOR_DATABASE_URL ?? process.env.DATABASE_URL });
await client.connect();
try {
  await client.query("BEGIN");
  if (refresh) await removeDeleted(tables);
  for (const [table, rows] of tables) {
    if (!rows) {
      console.log(`${table}: no ${table}.json, skipped`);
      continue;
    }
    const { rows: cols } = await client.query(
      "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
      [table],
    );
    const types = new Map(cols.map((c) => [c.column_name, c.data_type]));
    if (LOG_KEYS[table]) {
      rows.sort((a, b) => a.id - b.id); // the new ids keep the order
      types.delete("id");
    }
    let inserted = 0;
    for (const row of rows) {
      const keys = Object.keys(row).filter((k) => types.has(k));
      const res = await client.query(insertSql(table, keys, types), keys.map((k) => row[k]));
      inserted += res.rowCount ?? 0;
    }
    console.log(`${table}: ${rows.length} rows read, ${inserted} ${refresh && !LOG_KEYS[table] ? "inserted or refreshed" : "inserted"}`);
  }
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK");
  console.error(String(err));
  process.exit(1);
} finally {
  await client.end();
}
