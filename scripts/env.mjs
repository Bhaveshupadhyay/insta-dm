// Load KEY=value lines from .dev.vars (the file `wrangler dev` reads) into
// process.env, without overriding variables already set in the shell. Lets the
// eval scripts find GEMINI_API_KEY without it being typed on the command line.
import { existsSync, readFileSync } from "node:fs";

const file = new URL("../.dev.vars", import.meta.url);
if (existsSync(file)) {
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trimStart().startsWith("#")) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const value = parseValue(m[2]);
    if (value && process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

/**
 * Dotenv-style value, as wrangler reads .dev.vars: a quoted value keeps
 * everything inside the quotes (including #); an unquoted value ends at an
 * inline comment (" #") and is trimmed.
 */
export function parseValue(raw) {
  const v = raw.trim();
  const quoted = v.match(/^(['"`])([\s\S]*?)\1(\s+#.*)?\s*$/);
  if (quoted) return quoted[2];
  return v.replace(/(^|\s+)#.*$/, "").trim();
}
