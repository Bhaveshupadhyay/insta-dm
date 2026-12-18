#!/usr/bin/env node
// Reel analysis eval: run real Reels through the analysis the worker uses
// (src/analysis.ts) and score the call to action it finds.
//
//   node scripts/eval-reels.mjs                       # fixtures/eval-reels.json, from captions
//   IG_TOKEN=... node scripts/eval-reels.mjs          # fetches each Reel's media_url and watches the video
//   node scripts/eval-reels.mjs --media urls.json     # the same, with { "<media_id>": "<video url>" }
//
// GEMINI_API_KEY comes from the shell or .dev.vars; GEMINI_VIDEO_MODEL
// defaults to gemini-flash-latest, as in wrangler.jsonc.
//
// File: { reels: [{ id, caption, expected }] }. expected is the CTA type, or
// null for a Reel nobody has labelled yet (listed, not scored).
// Done when the right type is found for at least 90% of the Reels that have a
// CTA, over 30 real Reels, and no Reel without one gets a comment_for_dm.
// With fewer than 30 labelled Reels, exit code 0 only means this sample is fine;
// add --full to fail then, as the check for "done".
// Needs Node 22.18+ (loads the TypeScript sources directly).
import "./env.mjs";
import { readFileSync } from "node:fs";
import { analyze, captionScript } from "../src/analysis.ts";
import { deleteFile, openVideo, uploadVideo, waitForFile } from "../src/gemini-files.ts";

const args = process.argv.slice(2);
const full = args.includes("--full") && args.splice(args.indexOf("--full"), 1).length > 0;
const at = args.indexOf("--media");
const urls = at >= 0 ? JSON.parse(readFileSync(args.splice(at, 2)[1], "utf8")) : {};
const { reels } = JSON.parse(readFileSync(args[0] ?? new URL("../fixtures/eval-reels.json", import.meta.url), "utf8"));
const key = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_VIDEO_MODEL ?? "gemini-flash-latest";
if (!key) {
  console.error("GEMINI_API_KEY is not set. Put it in .dev.vars or export it in your shell.");
  process.exit(2);
}

const failed = (error) => ({ ok: false, error });
const { IG_TOKEN, IG_GRAPH_HOST = "graph.facebook.com", IG_API_VERSION = "v24.0" } = process.env;

/** { url } (null when Instagram gives none), or { failure }. */
async function mediaUrl(id) {
  if (urls[id] || !IG_TOKEN) return { url: urls[id] ?? null };
  try {
    const res = await fetch(`https://${IG_GRAPH_HOST}/${IG_API_VERSION}/${id}?fields=media_url`, {
      headers: { authorization: `Bearer ${IG_TOKEN}` },
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok ? { url: (await res.json()).media_url ?? null } : { failure: failed(`instagram_${res.status}`) };
  } catch (err) {
    return { failure: failed(`instagram: ${err}`) };
  }
}

async function once(reel) {
  const { url, failure } = await mediaUrl(reel.id);
  if (failure) return failure;
  if (!url) {
    const text = captionScript(reel.caption);
    return text ? analyze(key, model, { basis: "caption", text }) : failed("no video and no caption");
  }
  const video = await openVideo(url);
  if (!video.ok) return video;
  const up = await uploadVideo(key, video.body, video.mime);
  if (!up.ok) return up;
  try {
    const active = await waitForFile(key, up.file);
    return active.ok ? await analyze(key, model, { file: up.file, caption: reel.caption }) : active;
  } finally {
    await deleteFile(key, up.file.name);
  }
}

/** A busy model or a free-tier rate limit isn't a wrong answer: wait and ask again. */
async function run(reel) {
  let res = await once(reel);
  for (let i = 0; !res.ok && /_(429|5\d\d)/.test(res.error) && i < 4; i++) {
    await new Promise((r) => setTimeout(r, 20_000 * (i + 1)));
    res = await once(reel);
  }
  return res;
}

const TARGET = 30;
const results = new Array(reels.length);
let next = 0;
await Promise.all(
  Array.from({ length: 3 }, async () => {
    while (next < reels.length) {
      const i = next++;
      results[i] = await run(reels[i]);
    }
  }),
);

let withCta = 0, right = 0, falseDm = 0, errors = 0;
reels.forEach((reel, i) => {
  const r = results[i];
  if (!r.ok) {
    errors++;
    return console.log(`ERROR  ${reel.id}  ${r.error}`);
  }
  const { cta, basis, summary } = r.analysis;
  const scored = reel.expected !== null;
  const ok = cta.type === reel.expected;
  if (scored && reel.expected !== "none") (withCta++, ok && right++);
  if (scored && reel.expected !== "comment_for_dm" && cta.type === "comment_for_dm") falseDm++;
  console.log(`${!scored ? "?    " : ok ? "ok   " : "WRONG"}  ${reel.id}  ${basis}  ${cta.type}${scored && !ok ? ` (expected ${reel.expected})` : ""}  ${cta.confidence}  "${cta.offer}"  [${cta.trigger_phrases}]  ${summary.slice(0, 90).replaceAll("\n", " ")}`);
});
const pct = withCta ? (100 * right) / withCta : 0;
console.log(`\nCTA type right: ${right}/${withCta} (${pct.toFixed(0)}%). Wrongly offered a DM: ${falseDm}. Errors: ${errors}. Reels: ${reels.length}.`);
const labelled = reels.filter((r) => r.expected !== null).length;
if (labelled < TARGET) console.log(`Not the full check yet: ${labelled} of ${TARGET} labelled Reels.`);
process.exit(errors || pct < 90 || falseDm || (full && labelled < TARGET) ? 1 : 0);
