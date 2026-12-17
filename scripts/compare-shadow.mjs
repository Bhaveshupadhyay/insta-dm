#!/usr/bin/env node
/**
 * Shadow run check (phase 1): does the VPS decide what the Worker decided?
 *
 * 1. Export the Worker's decisions since the shadow run started (ms):
 *      npx wrangler d1 execute insta-dm --remote --json \
 *        --command "SELECT comment_id, label, dm_status, reply_status FROM comments WHERE commented_at > <ms>" > d1.json
 * 2. Compare them with Postgres, on the VPS:
 *      docker compose exec -T worker node scripts/compare-shadow.mjs - <ms> < d1.json
 *    (or locally with DATABASE_URL set: node scripts/compare-shadow.mjs d1.json <ms>)
 *
 * Labels come from a model, so a few differences are normal. The VPS runs in
 * DRY_RUN, so its "dry_run" counts as the Worker's "sent".
 * Exit code 1 when a comment is missing on the VPS or labels agree < 95%.
 */
import { readFileSync } from "node:fs";
import pg from "pg";

const [file, sinceArg] = process.argv.slice(2);
if (!file || !sinceArg) {
  console.error("usage: compare-shadow.mjs <d1.json|-> <since_ms>");
  process.exit(2);
}
const since = Number(sinceArg);
const raw = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
const d1Rows = Array.isArray(raw) ? raw.flatMap((r) => r.results ?? r) : raw.results;

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const { rows: pgRows } = await client.query(
  "SELECT comment_id, label, dm_status, reply_status FROM comments WHERE commented_at > $1",
  [since],
);
await client.end();

// "pending": not decided yet on that side (queued, mid-send or waiting for budget), so not compared.
const UNFINISHED = new Set(["queued", "pending", "sending", "posting"]);
const did = (s) => (UNFINISHED.has(s) ? "pending" : ["sent", "dry_run"].includes(s) ? "yes" : "no");
const finished = (id, col) => did(worker.get(id)[col]) !== "pending" && did(vps.get(id)[col]) !== "pending";
const worker = new Map(d1Rows.map((r) => [r.comment_id, r]));
const vps = new Map(pgRows.map((r) => [r.comment_id, r]));

const both = [...worker.keys()].filter((id) => vps.has(id));
const missingOnVps = [...worker.keys()].filter((id) => !vps.has(id));
const onlyOnVps = [...vps.keys()].filter((id) => !worker.has(id));
const labelDiff = both.filter((id) => worker.get(id).label !== vps.get(id).label);
const dmBoth = both.filter((id) => finished(id, "dm_status"));
const replyBoth = both.filter((id) => finished(id, "reply_status"));
const dmDiff = dmBoth.filter((id) => did(worker.get(id).dm_status) !== did(vps.get(id).dm_status));
const replyDiff = replyBoth.filter((id) => did(worker.get(id).reply_status) !== did(vps.get(id).reply_status));

const pct = (n, of = both.length) => (of ? ((100 * (of - n)) / of).toFixed(1) + "%" : "n/a");
console.log(`Worker: ${worker.size} comments, VPS: ${vps.size}, in both: ${both.length}`);
console.log(`Missing on the VPS: ${missingOnVps.length}${missingOnVps.length ? "  " + missingOnVps.slice(0, 20).join(", ") : ""}`);
console.log(`Only on the VPS: ${onlyOnVps.length} (comments the VPS found by its own sweep)`);
console.log(`Labels agree: ${pct(labelDiff.length)}   DM decision agrees: ${pct(dmDiff.length, dmBoth.length)} of ${dmBoth.length} finished   Reply decision agrees: ${pct(replyDiff.length, replyBoth.length)} of ${replyBoth.length} finished`);
for (const id of [...new Set([...labelDiff, ...dmDiff, ...replyDiff])].slice(0, 30)) {
  const a = worker.get(id);
  const b = vps.get(id);
  console.log(`  ${id}: worker ${a.label}/${a.dm_status}/${a.reply_status}  vps ${b.label}/${b.dm_status}/${b.reply_status}`);
}
const labelAgreement = both.length ? (both.length - labelDiff.length) / both.length : 1;
process.exit(missingOnVps.length > 0 || labelAgreement < 0.95 ? 1 : 0);
