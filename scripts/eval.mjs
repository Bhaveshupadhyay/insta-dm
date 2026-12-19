#!/usr/bin/env node
// Prompt eval: run the eval set through the classifier the Worker uses (the
// Decisions API for every comment with text; no keyword rules) and score
// "gets the DM" against the expected answer.
//
//   node scripts/eval.mjs                          # fixtures/eval-comments.json
//   node scripts/eval.mjs fixtures/eval-real.json  # real comments, several Reels
//   node scripts/eval.mjs fixtures/eval-offers.json  # Reels with a saved offer (phase 5)
//
// GEMINI_API_KEY comes from the shell or from .dev.vars.
//
// The file is either one Reel ({ reel_title, keywords, comments }) or several
// ({ reels: [{ id, reel_title, keywords, comments }] }). A Reel's keywords are
// sent as request_phrases (context, not a match); with `offer` and `intent` the
// question is about that offer, as for a saved call to action. A comment may carry `count`
// (how many identical copies were seen) and `ambiguous: true` (left out of
// the score, listed at the end).
//
// Done when accuracy on wants_link vs everything else is ≥ 95%.
// Needs Node 22.18+ (loads the TypeScript sources directly).
import "./env.mjs";
import { readFileSync } from "node:fs";
import { initialClassification } from "../src/classify.ts";
import { decide } from "../src/decisions.ts";

const file = process.argv[2] ?? new URL("../fixtures/eval-comments.json", import.meta.url);
const data = JSON.parse(readFileSync(file, "utf8"));
const reels = data.reels ?? [{ id: "-", reel_title: data.reel_title ?? null, keywords: data.keywords ?? [], offer: data.offer, intent: data.intent, comments: data.comments }];
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("GEMINI_API_KEY is not set. Put it in .dev.vars (GEMINI_API_KEY=...) or export it in your shell.");
  process.exit(2);
}
const GROUP = 10; // same as the queue's max_batch_size

const rows = [];
let calls = 0;
let failedCalls = 0;
for (const reel of reels) {
  const reelRows = reel.comments.map((c) => {
    const init = initialClassification(c.text);
    return { ...c, reel: reel.id, n: c.count ?? 1, unclear: init.unclear, label: init.label, source: init.source };
  });
  const toAsk = reelRows.filter((r) => r.unclear);
  // The Worker makes one Decisions call per Reel per batch of up to 10.
  for (let i = 0; i < toAsk.length; i += GROUP) {
    const group = toAsk.slice(i, i + GROUP);
    calls++;
    const ask = () =>
      decide(
        apiKey,
        { title: reel.reel_title ?? null, requestPhrases: reel.keywords ?? [], offer: reel.offer, intent: reel.intent },
        group.map((r, j) => ({ id: String(i + j), text: r.text })),
      );
    let out = await ask();
    // Free tier allows 50,000 input tokens a minute: wait out a 429 instead of
    // scoring the fallback (which would count every comment as "no DM").
    for (let tries = 0; !out.ok && out.status === 429 && tries < 5; tries++) {
      const wait = Number(out.error.match(/retry in (\d+)s/)?.[1] ?? 30) + 2;
      console.error(`429 on reel ${reel.id}, waiting ${wait}s`);
      await new Promise((res) => setTimeout(res, wait * 1000));
      out = await ask();
    }
    if (!out.ok) {
      failedCalls++;
      console.error(`Decisions call failed (reel ${reel.id}): ${out.error}`);
    }
    group.forEach((r, j) => {
      const res = out.ok ? out.results.get(String(i + j)) : undefined;
      r.label = res ? res.label : "review";
      r.source = res ? "decisions" : "fallback";
      r.confidence = res?.confidence;
    });
  }
  rows.push(...reelRows);
}

const dm = (r) => r.label === "wants_link";
const scored = rows.filter((r) => !r.ambiguous);
const pct = (n, d) => (d ? ((100 * n) / d).toFixed(1) + "%" : "n/a");

function score(list, w) {
  const sum = (f) => list.filter(f).reduce((s, r) => s + w(r), 0);
  const tp = sum((r) => dm(r) && r.wants_link);
  const fp = sum((r) => dm(r) && !r.wants_link);
  const fn = sum((r) => !dm(r) && r.wants_link);
  const all = sum(() => true);
  return {
    all,
    acc: pct(all - fp - fn, all),
    prec: pct(tp, tp + fp),
    rec: pct(tp, tp + fn),
    fp,
    fn,
    review: sum((r) => r.label === "review"),
    reviewMissed: sum((r) => r.wants_link && r.label === "review"),
  };
}
const u = score(scored, () => 1);
const v = score(scored, (r) => r.n);

console.log(`\nDecisions API on every comment (${calls} calls, ${failedCalls} failed)`);
console.log(`Reels: ${reels.length}  Distinct comments: ${rows.length}  (all copies: ${rows.reduce((s, r) => s + r.n, 0)}; ambiguous, not scored: ${rows.length - scored.length})`);
console.log(`\n                         distinct     all copies`);
console.log(`Accuracy (DM vs no DM):  ${u.acc.padEnd(12)} ${v.acc}   [target ≥ 95%]`);
console.log(`Precision:               ${u.prec.padEnd(12)} ${v.prec}   (wrong DMs: ${u.fp} / ${v.fp})`);
console.log(`Recall:                  ${u.rec.padEnd(12)} ${v.rec}   (missed requests: ${u.fn} / ${v.fn}; in review: ${u.reviewMissed} / ${v.reviewMissed})`);
console.log(`Review:                  ${String(u.review).padEnd(12)} ${v.review}`);

if (reels.length > 1) {
  console.log("\nBy reel (distinct):");
  for (const reel of reels) {
    const s = score(scored.filter((r) => r.reel === reel.id), () => 1);
    console.log(`  ${String(reel.id).padEnd(3)} acc ${s.acc.padEnd(7)} wrong DMs ${s.fp}  missed ${s.fn}  (${s.all})  ${reel.reel_title ?? ""}`.slice(0, 120));
  }
}

const byKind = {};
for (const r of scored) {
  byKind[r.kind] ??= { n: 0, ok: 0 };
  byKind[r.kind].n++;
  if (dm(r) === r.wants_link) byKind[r.kind].ok++;
}
console.log("\nBy kind (distinct):");
for (const [k, s] of Object.entries(byKind)) console.log(`  ${k.padEnd(20)} ${s.ok}/${s.n}`);

const labelled = {};
for (const r of scored.filter((r) => !r.wants_link)) labelled[r.label] = (labelled[r.label] ?? 0) + 1;
console.log("\nLabels given to non-requests:", labelled);

const wrong = scored.filter((r) => dm(r) !== r.wants_link);
if (wrong.length) {
  console.log("\nMistakes:");
  for (const r of wrong) {
    const conf = r.confidence !== undefined ? ` p=${r.confidence.toFixed(2)}` : "";
    const times = r.n > 1 ? ` ×${r.n}` : "";
    console.log(`  [${r.wants_link ? "missed" : "wrong DM"}] ${r.reel} ${r.label} (${r.source}${conf})${times}: ${JSON.stringify(r.text)}`);
  }
}
const amb = rows.filter((r) => r.ambiguous);
if (amb.length) {
  console.log("\nAmbiguous (not scored):");
  for (const r of amb) console.log(`  ${r.reel} expected ${r.wants_link ? "DM" : "no DM"}, got ${r.label}: ${JSON.stringify(r.text)}`);
}
if (scored.length === 0) {
  console.error("\nNo comments left to score (every row is ambiguous or the set is empty): cannot check the 95% target.");
  process.exitCode = 1;
} else if (failedCalls || (u.all - u.fp - u.fn) / u.all < 0.95) {
  process.exitCode = 1;
}
