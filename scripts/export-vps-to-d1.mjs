#!/usr/bin/env node
/**
 * Rollback (docs/VPS_RUNBOOK.md, section 7): write what the VPS decided since
 * cutover as SQL for D1, so the Worker's duplicate guards see it before the
 * Worker posts again.
 *
 *   node scripts/export-vps-to-d1.mjs <since_ms> > vps-to-d1.sql
 *   npx wrangler d1 execute insta-dm --remote --file vps-to-d1.sql
 *
 * Since cutover the VPS is the source of truth, so use this only after the import
 * with --refresh (import-d1.mjs):
 * - accounts, audit_log and everything of connected accounts' Reels: D1's rows are
 *   replaced by the VPS's. So what a creator deleted on the VPS is gone from D1 too,
 *   and pauses and settings made there count. (Access tokens are in the output.)
 * - reels, ctas: inserted, or replace the D1 row. The own account's other rows stay.
 * - comments, written at or after <since_ms> (take it before the VPS worker starts):
 *   inserted, or replace the D1 row when the VPS's row records a real send (a DM sent
 *   or attempted, a reply sent or being posted) or is newer. A DM the VPS left
 *   mid-send is written as `failed`, so the Worker's reconciler never sends it again.
 * - threads, since then: inserted, or replace an older D1 row. dm_recipients:
 *   inserted unless D1 already has that person for that Reel.
 * Safe to apply twice. The last line is "-- end": without it the file was cut off.
 * A summary goes to stderr.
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

// The VPS row wins over D1's when this holds (a D1 row can be newer: a dry-run
// Worker that processed the comment after the VPS answered it).
const VPS_SENT = "excluded.dm_status IN ('sent', 'failed') OR excluded.reply_status IN ('sent', 'posting')";

const OF_CONNECTED = "media_id IN (SELECT media_id FROM reels WHERE ig_user_id IS NOT NULL)";

/** First, in D1. A NULL owner is the server's own account. */
const CLEAR = [
  ...["comments", "dm_recipients", "threads", "ctas"].map((t) => `DELETE FROM ${t} WHERE ${OF_CONNECTED};`),
  "DELETE FROM reels WHERE ig_user_id IS NOT NULL;",
  "DELETE FROM accounts;",
  "DELETE FROM audit_log;",
];

/** since: only rows from then on, and all of connected accounts. Without a key: a log, added in order under D1's own ids. */
const TABLES = [
  { name: "accounts", key: ["ig_user_id"], wins: "TRUE" },
  { name: "reels", key: ["media_id"], wins: "TRUE" },
  { name: "ctas", key: ["media_id"], wins: "TRUE" },
  { name: "audit_log", key: null },
  { name: "comments", key: ["comment_id"], wins: `${VPS_SENT} OR excluded.updated_at > comments.updated_at`, since: "updated_at" },
  { name: "threads", key: ["root_comment_id"], wins: "excluded.updated_at > threads.updated_at", since: "updated_at" },
  { name: "dm_recipients", key: ["media_id", "user_id"], wins: null, since: "sent_at" },
];

function read(table) {
  // Table and column names come from TABLES above, never from input.
  if (table.since) return client.query(`SELECT * FROM ${table.name} WHERE ${table.since} >= $1 OR ${OF_CONNECTED} ORDER BY ${table.since}`, [since]);
  return client.query(`SELECT * FROM ${table.name} ORDER BY ${table.key ?? "id"}`);
}

/** A DM cut off mid-send may have gone out: never let the Worker send it again. */
function settle(table, row) {
  if (table.name !== "comments" || row.dm_status !== "sending") return row;
  return { ...row, dm_status: "failed", last_error: "rollback:send_unknown" };
}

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
  const cols = Object.keys(row).filter((c) => table.key || c !== "id");
  const insert = `INSERT INTO ${table.name} (${cols.join(", ")}) VALUES (${cols.map((c) => literal(row[c])).join(", ")})`;
  if (!table.key) return `${insert};`;
  const target = `ON CONFLICT(${table.key.join(", ")})`;
  if (!table.wins) return `${insert} ${target} DO NOTHING;`;
  const set = cols.filter((c) => !table.key.includes(c)).map((c) => `${c} = excluded.${c}`).join(", ");
  return `${insert} ${target} DO UPDATE SET ${set} WHERE ${table.wins};`;
}

const client = new pg.Client({ connectionString: process.env.MIGRATOR_DATABASE_URL ?? process.env.DATABASE_URL });
await client.connect();
try {
  const out = [`-- insta-dm: VPS state since ${since} (${new Date(since).toISOString()})`, ...CLEAR];
  for (const table of TABLES) {
    const { rows } = await read(table);
    for (const row of rows) out.push(upsert(table, settle(table, row)));
    console.error(`${table.name}: ${rows.length} rows`);
  }
  process.stdout.write(out.join("\n") + "\n-- end\n");
} finally {
  await client.end();
}
