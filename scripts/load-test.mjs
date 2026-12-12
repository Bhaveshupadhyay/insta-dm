#!/usr/bin/env node
// Send N signed fake comment webhooks to a deployed Worker (keep DRY_RUN=true).
//
//   IG_APP_SECRET=... node scripts/load-test.mjs https://<worker>/webhook <media_id> [count=1000] [per_request=10]
//
// Each comment gets a unique comment ID and user ID, so every one is a
// separate link request. Afterwards:
//   npx wrangler d1 execute insta-dm --remote --command \
//     "SELECT dm_status, COUNT(*) FROM comments WHERE comment_id LIKE 'load-%' GROUP BY dm_status"
// expect 600 dry_run and the rest pending (budget_exhausted).
import { createHmac, randomUUID } from "node:crypto";

const [url, mediaId, countArg = "1000", perArg = "10"] = process.argv.slice(2);
const secret = process.env.IG_APP_SECRET;
if (!url || !mediaId || !secret) {
  console.error("usage: IG_APP_SECRET=... node scripts/load-test.mjs <webhook-url> <media_id> [count] [per_request]");
  process.exit(1);
}
const count = Number(countArg);
const per = Number(perArg);
const run = randomUUID().slice(0, 8);
const texts = ["link", "link plz", "details bhejo", "send pls", "pdf?", "guide chahiye", "LINKKK 🙏", "me"];

let sent = 0;
let failed = 0;
const started = Date.now();
for (let i = 0; i < count; i += per) {
  const changes = [];
  for (let j = i; j < Math.min(i + per, count); j++) {
    changes.push({
      field: "comments",
      value: {
        id: `load-${run}-${j}`,
        text: texts[j % texts.length],
        from: { id: `load-user-${run}-${j}`, username: `load_${j}` },
        media: { id: mediaId, media_product_type: "REELS" },
      },
    });
  }
  const body = JSON.stringify({ object: "instagram", entry: [{ id: "load", time: Math.floor(Date.now() / 1000), changes }] });
  const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  const res = await fetch(url, { method: "POST", body, headers: { "content-type": "application/json", "x-hub-signature-256": sig } });
  if (res.ok) sent += changes.length;
  else failed += changes.length;
}
console.log(`run ${run}: queued ${sent}, failed ${failed}, in ${((Date.now() - started) / 1000).toFixed(1)}s`);
