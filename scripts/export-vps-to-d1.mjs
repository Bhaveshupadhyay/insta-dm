#!/usr/bin/env node
/**
 * Rollback (docs/VPS_RUNBOOK.md, section 7): write what the VPS decided since
 * cutover as SQL for D1, so the Worker's duplicate guards see it before the
 * Worker posts again.
 *
 *   node scripts/export-vps-to-d1.mjs <since_ms> > vps-to-d1.sql
 *   npx wrangler d1 execute insta-dm --remote --file vps-to-d1.sql
 *
 * comments and threads: inserted, or replace the D1 row when the VPS's copy is
 * newer (updated_at). dm_recipients: inserted unless D1 already has that person
 * for that Reel. Safe to apply twice. A summary goes to stderr.
 */
import pg from "pg";

const sinceArg = process.argv[2];
if (sinceArg === undefined || !/^\d+$/.test(sinceArg)) {
  console.error("usage: export-vps-to-d1.mjs <since_ms>   (0 for everything)");
  process.exit(2);
}
const since = Number(sinceArg);

// bigint columns hold ms timestamps: read them as numbers, as D1 stores them.
pg.types.setTypeParser(20, (v) => Number(v));

const TABLES = [
  { name: "comments", key: ["comment_id"], newer: "updated_at", since: "updated_at" },
  { name: "threads", key: ["root_comment_id"], newer: "updated_at", since: "updated_at" },
  { name: "dm_recipients", key: ["media_id", "user_id"], newer: null, since: "sent_at" },
];

/** A value as an SQLite literal. */
function literal(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`not a finite number: ${v}`);
    return String(v);
  }
  return `'${String(v).replaceAll("'", "''")}'`;
}

function upsert(table, row) {
  const cols = Object.keys(row);
  const insert = `INSERT INTO ${table.name} (${cols.join(", ")}) VALUES (${cols.map((c) => literal(row[c])).join(", ")})`;
  const target = `ON CONFLICT(${table.key.join(", ")})`;
  if (!table.newer) return `${insert} ${target} DO NOTHING;`;
  const set = cols.filter((c) => !table.key.includes(c)).map((c) => `${c} = excluded.${c}`).join(", ");
  return `${insert} ${target} DO UPDATE SET ${set} WHERE excluded.${table.newer} > ${table.name}.${table.newer};`;
}

const client = new pg.Client({ connectionString: process.env.MIGRATOR_DATABASE_URL ?? process.env.DATABASE_URL });
await client.connect();
try {
  const out = [`-- insta-dm: VPS state since ${since} (${new Date(since).toISOString()})`];
  for (const table of TABLES) {
    const { rows } = await client.query(`SELECT * FROM ${table.name} WHERE ${table.since} > $1 ORDER BY ${table.since}`, [since]);
    for (const row of rows) out.push(upsert(table, row));
    console.error(`${table.name}: ${rows.length} rows`);
  }
  process.stdout.write(out.join("\n") + "\n");
} finally {
  await client.end();
}
