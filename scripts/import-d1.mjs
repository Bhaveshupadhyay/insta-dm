#!/usr/bin/env node
/**
 * Load the JSON from scripts/export-d1.sh into Postgres. Safe to run again.
 *
 * Default: rows already in Postgres are kept as they are (ON CONFLICT DO NOTHING).
 * Used before the shadow run.
 *
 * --refresh, at cutover (docs/VPS_RUNBOOK.md, section 7): the Worker is the source
 * of truth, so a row it also has is overwritten with its version: its settings
 * (a Reel disabled since the first import) and its real sent/dry-run states win
 * over the shadow run's. Rows only on the VPS are kept.
 *
 * dead_letters and audit_log only grow, and both databases number their rows from 1,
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

const client = new pg.Client({ connectionString: process.env.MIGRATOR_DATABASE_URL ?? process.env.DATABASE_URL });
await client.connect();
try {
  await client.query("BEGIN");
  for (const table of TABLES) {
    const file = join(dir, `${table}.json`);
    if (!existsSync(file)) {
      console.log(`${table}: no ${table}.json, skipped`);
      continue;
    }
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const rows = Array.isArray(raw) ? raw.flatMap((r) => r.results ?? []) : (raw.results ?? []);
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
