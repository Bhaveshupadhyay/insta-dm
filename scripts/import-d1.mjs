#!/usr/bin/env node
/**
 * Load the JSON from scripts/export-d1.sh into Postgres. Safe to run again:
 * rows already there are kept as they are (ON CONFLICT DO NOTHING), so run it
 * once before the shadow run and once more right before cutover.
 *
 * On the VPS, from deploy/ (the migrate service connects as the schema owner):
 *   docker compose run --rm --no-deps -v "$PWD/../d1-export:/import:ro" migrate node scripts/import-d1.mjs /import
 *
 * Only columns that exist in Postgres are copied.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: import-d1.mjs <dir>");
  process.exit(2);
}
const TABLES = ["reels", "comments", "dm_recipients", "threads", "dead_letters", "accounts"];

const client = new pg.Client({ connectionString: process.env.MIGRATOR_DATABASE_URL ?? process.env.DATABASE_URL });
let deadLetters = 0;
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
                   VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) ON CONFLICT DO NOTHING`;
      const res = await client.query(sql, keys.map((k) => row[k]));
      inserted += res.rowCount ?? 0;
    }
    if (table === "dead_letters") deadLetters = inserted;
    console.log(`${table}: ${rows.length} rows read, ${inserted} inserted`);
  }
  // dead_letters ids came from D1: move the identity past them (needs the owner).
  if (deadLetters > 0) {
    await client.query("SELECT setval(pg_get_serial_sequence('dead_letters', 'id'), (SELECT max(id) FROM dead_letters))");
  }
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK");
  console.error(String(err));
  process.exit(1);
} finally {
  await client.end();
}
