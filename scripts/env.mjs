// Load KEY=value lines from .dev.vars (the file `wrangler dev` reads) into
// process.env, without overriding variables already set in the shell. Lets the
// eval scripts find GEMINI_API_KEY without it being typed on the command line.
import { existsSync, readFileSync } from "node:fs";

const file = new URL("../.dev.vars", import.meta.url);
if (existsSync(file)) {
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trimStart().startsWith("#")) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, "$2");
    if (value && process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
