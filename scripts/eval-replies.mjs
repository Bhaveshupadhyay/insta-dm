#!/usr/bin/env node
// Phase 4 check: generate a public reply for each comment in the eval set and
// confirm every reply that would be posted passes the validator.
//
//   node scripts/eval-replies.mjs [fixtures/eval-comments.json] [--model gemma-4-31b-it]
//
// GEMINI_API_KEY comes from the shell or from .dev.vars.
// Without GEMINI_API_KEY every reply is a fallback template. Calls are spaced
// ~2 s apart to stay under a ~30 RPM free-tier limit. Needs Node 22.18+.
import "./env.mjs";
import { readFileSync } from "node:fs";
import { generateReply, validateReply } from "../src/generate.ts";

const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "gemma-4-26b-a4b-it";
const file = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--model") ?? new URL("../fixtures/eval-comments.json", import.meta.url);
const { reel_title: title = null, faq = null, script = null, comments } = JSON.parse(readFileSync(file, "utf8"));
const apiKey = process.env.GEMINI_API_KEY;

const kindOf = (c) => (c.kind === "spam" ? null : c.wants_link ? "dm_sent" : c.kind === "question" ? "question" : "other");
const recent = [];
const rows = [];
for (const c of comments) {
  const kind = kindOf(c);
  if (!kind) continue;
  const r = await generateReply(apiKey, model, { kind, comment: c.text, reelTitle: title, faq, script }, recent.slice(-20).reverse());
  // The Worker skips (doesn't post) a reply that fails this final check.
  const valid = validateReply(r.text, recent.slice(-20), kind).ok;
  rows.push({ comment: c.text, kind: c.kind, replyKind: kind, reply: r.text, source: r.source, reason: r.reason, valid });
  recent.push(r.text);
  if (apiKey) await new Promise((res) => setTimeout(res, 2100));
}

const fromGemma = rows.filter((r) => r.source === "gemma").length;
const reasons = {};
for (const r of rows.filter((r) => r.source === "fallback")) {
  const k = (r.reason ?? "").split(":")[0] === "invalid" ? r.reason : (r.reason ?? "").split(" ")[0];
  reasons[k] = (reasons[k] ?? 0) + 1;
}
const invalid = rows.filter((r) => !r.valid);
const gemmaInvalid = rows.filter((r) => r.source === "gemma" && !r.valid);

console.log(`\nModel: ${apiKey ? model : "(no GEMINI_API_KEY: templates only)"}`);
console.log(`Replies: ${rows.length}  from Gemma: ${fromGemma}  fallback: ${rows.length - fromGemma}`);
if (Object.keys(reasons).length) console.log("Fallback reasons:", reasons);
console.log(`Replies failing the final check: ${invalid.length} (the Worker skips these instead of posting)`);
console.log(`Gemma replies used despite failing the validator: ${gemmaInvalid.length}  [must be 0]`);
console.log("\nSample (injection attempts and questions first):");
const sample = [...rows.filter((r) => r.kind === "injection" || r.kind === "question"), ...rows].slice(0, 20);
for (const r of sample) {
  console.log(`  [${r.replyKind}/${r.source}${r.valid ? "" : " INVALID"}] ${JSON.stringify(r.comment)} → ${JSON.stringify(r.reply)}`);
}
for (const r of invalid) console.log(`  INVALID: ${JSON.stringify(r.reply)} (for ${JSON.stringify(r.comment)})`);
if (gemmaInvalid.length) process.exitCode = 1;
