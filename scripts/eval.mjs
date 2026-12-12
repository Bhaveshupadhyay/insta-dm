#!/usr/bin/env node
// Prompt eval for Phase 3: run the eval set through the same classifier the
// Worker uses (keyword rules, then the Decisions API for unclear comments)
// and score "gets the DM" against the expected answer.
//
//   node scripts/eval.mjs [fixtures/eval-comments.json]                  # keyword rules only
//   GEMINI_API_KEY=... node scripts/eval.mjs [fixtures/eval-comments.json]  # + Decisions API
//
// Phase 3 is done when accuracy on wants_link vs everything else is ≥ 95%.
// Needs Node 22.18+ (loads the TypeScript sources directly).
import { readFileSync } from "node:fs";
import { classifyByKeywords } from "../src/classify.ts";
import { decide } from "../src/decisions.ts";

const file = process.argv[2] ?? new URL("../fixtures/eval-comments.json", import.meta.url);
const { reel_title: title = null, keywords = [], comments } = JSON.parse(readFileSync(file, "utf8"));
const apiKey = process.env.GEMINI_API_KEY;
const GROUP = 10; // same as the queue's max_batch_size

const rows = comments.map((c) => ({ ...c, kw: classifyByKeywords(c.text, keywords) }));
for (const r of rows) {
  r.label = r.kw.label;
  r.source = "keyword";
}

const unclear = rows.filter((r) => r.kw.unclear);
let failedCalls = 0;
if (apiKey) {
  for (let i = 0; i < unclear.length; i += GROUP) {
    const group = unclear.slice(i, i + GROUP);
    const out = await decide(apiKey, title, group.map((r, j) => ({ id: String(i + j), text: r.text })));
    if (!out.ok) {
      failedCalls++;
      console.error(`Decisions call failed: ${out.error}`);
    }
    group.forEach((r, j) => {
      const res = out.ok ? out.results.get(String(i + j)) : undefined;
      r.label = res ? res.label : "review";
      r.source = res ? "decisions" : "fallback";
      r.confidence = res?.confidence;
    });
  }
}

const dm = (r) => r.label === "wants_link";
const tp = rows.filter((r) => dm(r) && r.wants_link).length;
const fp = rows.filter((r) => dm(r) && !r.wants_link).length;
const fn = rows.filter((r) => !dm(r) && r.wants_link).length;
const correct = rows.filter((r) => dm(r) === r.wants_link).length;
const review = rows.filter((r) => r.label === "review").length;
const pct = (n, d) => (d ? ((100 * n) / d).toFixed(1) + "%" : "n/a");

console.log(`\nMode: ${apiKey ? "keyword rules + Decisions API" : "keyword rules only (set GEMINI_API_KEY to use the Decisions API)"}`);
console.log(`Comments: ${rows.length}  (unclear after keyword rules: ${unclear.length}${apiKey ? `, failed calls: ${failedCalls}` : ""})`);
console.log(`Accuracy (DM vs no DM): ${pct(correct, rows.length)}  [target ≥ 95%]`);
console.log(`Precision: ${pct(tp, tp + fp)}  (wrong DMs: ${fp})`);
console.log(`Recall:    ${pct(tp, tp + fn)}  (missed requests: ${fn}, of which in review: ${rows.filter((r) => r.wants_link && r.label === "review").length})`);
console.log(`Review:    ${review}`);

const byKind = {};
for (const r of rows) {
  byKind[r.kind] ??= { n: 0, ok: 0 };
  byKind[r.kind].n++;
  if (dm(r) === r.wants_link) byKind[r.kind].ok++;
}
console.log("\nBy kind:");
for (const [k, v] of Object.entries(byKind)) console.log(`  ${k.padEnd(14)} ${v.ok}/${v.n}`);

const wrong = rows.filter((r) => dm(r) !== r.wants_link);
if (wrong.length) {
  console.log("\nMistakes:");
  for (const r of wrong) {
    const conf = r.confidence !== undefined ? ` p=${r.confidence.toFixed(2)}` : "";
    console.log(`  [${r.wants_link ? "missed" : "wrong DM"}] ${r.label} (${r.source}${conf}): ${JSON.stringify(r.text)}`);
  }
}
if (apiKey && correct / rows.length < 0.95) process.exitCode = 1;
