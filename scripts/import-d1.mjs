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
 * over the shadow run's. Rows only on the VPS are kept. dead_letters and audit_log,
 * which only grow, are never overwritten.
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
const APPEND_ONLY = new Set(["dead_letters", "audit_log"]);

/** What to do when the row exists: keep it, or (with --refresh) take the Worker's values. */
function onConflict(table, keys) {
  if (!refresh || APPEND_ONLY.has(table)) return "ON CONFLICT DO NOTHING";
  const set = keys.map((k) => `"${k}" = excluded."${k}"`).join(", ");
  // Every table here has a single primary key, named <table>_pkey by default.
  return `ON CONFLICT ON CONSTRAINT ${table}_pkey DO UPDATE SET ${set}`;
}

const client = new pg.Client({ connectionString: process.env.MIGRATOR_DATABASE_URL ?? process.env.DATABASE_URL });
const withNewIds = []; // tables with an identity id that got rows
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
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
      [table],
    );
    const known = new Set(cols.map((c) => c.column_name));
    let inserted = 0;
    for (const row of rows) {
      const keys = Object.keys(row).filter((k) => known.has(k));
      const sql = `INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(", ")})
                   VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) ${onConflict(table, keys)}`;
      const res = await client.query(sql, keys.map((k) => row[k]));
      inserted += res.rowCount ?? 0;
    }
    if (APPEND_ONLY.has(table) && inserted > 0) withNewIds.push(table);
    console.log(`${table}: ${rows.length} rows read, ${inserted} ${refresh && !APPEND_ONLY.has(table) ? "inserted or refreshed" : "inserted"}`);
  }
  // These ids came from D1: move the identity past them (needs the owner).
  for (const t of withNewIds) {
    await client.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT max(id) FROM ${t}))`);
  }
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK");
  console.error(String(err));
  process.exit(1);
} finally {
  await client.end();
}
