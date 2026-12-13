#!/usr/bin/env node
// Set a Reel's script from one of your video-script files (makable-videos
// video-scripts/*.md): the spoken part ("## Voiceover", "## Script" or
// "## Narration") and "## Caption", nothing else. For a series file, --part N
// takes the "## पार्ट N" / "## भाग N" / "## Part N" section instead.
// A script set this way is never overwritten by the one Gemini writes.
//
//   WORKER=https://insta-dm.<you>.workers.dev ADMIN_TOKEN=... \
//     node scripts/push-script.mjs ../makable-videos/video-scripts/baagh-ka-pyaar.md <media_id>
//   node scripts/push-script.mjs ../makable-videos/video-scripts/dosti-series.md <media_id> --part 2
//
// Without WORKER it only prints what it would send.
import "./env.mjs";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const partIdx = args.indexOf("--part");
const part = partIdx >= 0 ? args.splice(partIdx, 2)[1] : null;
const [file, mediaId] = args;
if (!file || !mediaId || (partIdx >= 0 && !/^\d+$/.test(part ?? ""))) {
  console.error("usage: node scripts/push-script.mjs <script.md> <media_id> [--part N]");
  process.exit(1);
}

/** The body of the first "## <name…>" section, up to the next "## ". */
function section(md, name) {
  const m = md.match(new RegExp(`^##\\s+(?:${name})(?:[^\\S\\n][^\\n]*)?\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, "mi"));
  return m ? m[1].trim() : "";
}

const md = readFileSync(file, "utf8");
const voiceover = part ? section(md, `(?:पार्ट|भाग|Part)\\s+${part}\\b`) : section(md, "Voiceover|Script|Narration");
const caption = section(md, "Caption");
if (!voiceover) {
  console.error(part ? `${file} has no "## पार्ट ${part}" (or भाग / Part) section` : `${file} has no "## Voiceover" or "## Script" section (series file? add --part N)`);
  process.exit(1);
}
const script = [`Voiceover:\n${voiceover}`, caption && `Caption: ${caption}`].filter(Boolean).join("\n\n");
if (script.length > 4000) {
  console.error(`script is ${script.length} characters; the limit is 4,000. Shorten the voiceover or send a summary.`);
  process.exit(1);
}

const body = { media_id: mediaId, script };
const { WORKER, ADMIN_TOKEN } = process.env;
if (!WORKER) {
  console.log(`${script.length} characters. Set WORKER and ADMIN_TOKEN to send:\n`);
  console.log(JSON.stringify(body, null, 2));
  process.exit(0);
}
const res = await fetch(`${WORKER.replace(/\/$/, "")}/admin/reels`, {
  method: "POST",
  headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const out = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`${res.status}: ${out.error ?? "failed"}${res.status === 400 && /keywords/.test(out.error ?? "") ? " (the Reel isn't known yet: wait for the hourly sweep to find it)" : ""}`);
  process.exit(1);
}
console.log(`Saved: ${out.reel.media_id}, script ${out.reel.script.length} characters (${out.reel.script_source}).`);
