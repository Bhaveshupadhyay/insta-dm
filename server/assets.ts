/**
 * The built dashboard (dist/web) as the Worker's ASSETS binding. Every file is
 * read once at startup, so a request can only name a file that was built.
 */
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { log } from "../src/log";
import type { Env } from "../src/types";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export function assets(dir: string): NonNullable<Env["ASSETS"]> {
  const files = new Map<string, { body: Uint8Array<ArrayBuffer>; type: string }>();
  try {
    for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      const path = join(f.parentPath, f.name);
      const served = `/${relative(dir, path).split(sep).join("/")}`.replace(/\/index\.html$/, "/");
      files.set(served, { body: new Uint8Array(readFileSync(path)), type: TYPES[extname(path)] ?? "application/octet-stream" });
    }
  } catch (err) {
    log("warn", "assets.missing", { dir, error: String(err) });
  }
  return {
    async fetch(request) {
      const file = files.get(new URL(request.url).pathname);
      return file ? new Response(file.body, { headers: { "content-type": file.type } }) : new Response("not found", { status: 404 });
    },
  };
}
