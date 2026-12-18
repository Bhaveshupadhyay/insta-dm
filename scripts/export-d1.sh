#!/bin/bash
# Export the Worker's D1 data as JSON, one file per table, for import-d1.mjs.
# Run on your laptop (where wrangler is logged in):
#   scripts/export-d1.sh d1-export           # remote D1
#   scripts/export-d1.sh d1-export --local   # local dev D1
set -euo pipefail
out="${1:?usage: export-d1.sh <dir> [--local]}"
where="${2:---remote}"
mkdir -p "$out"
for t in reels comments dm_recipients threads dead_letters accounts ctas audit_log; do
  npx wrangler d1 execute insta-dm "$where" --json --command "SELECT * FROM $t" > "$out/$t.json"
  echo "$t: $(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log((r[0]?.results??[]).length)' "$out/$t.json") rows"
done
