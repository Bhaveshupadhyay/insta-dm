/**
 * Serves the dashboard (web/, built into dist/web) under /app: the files in
 * /app/assets/ as they are, and index.html for every other path, which the app
 * routes itself. The data behind it needs a session (src/dashboard.ts).
 */
import type { Env } from "./types";

const HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export async function handleApp(request: Request, env: Env): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method)) return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  const url = new URL(request.url);
  const isFile = url.pathname.startsWith("/app/assets/");
  const res = await env.ASSETS?.fetch(new Request(new URL(isFile ? url.pathname : "/app/", url)));
  if (!res?.ok) return missing(isFile);
  return new Response(request.method === "HEAD" ? null : res.body, { status: 200, headers: headersFor(res, isFile) });
}

function headersFor(res: Response, isFile: boolean): Headers {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(HEADERS)) headers.set(k, v);
  // File names carry a hash of their content; index.html points to the current ones.
  headers.set("cache-control", isFile ? "public, max-age=31536000, immutable" : "no-cache");
  return headers;
}

const missing = (isFile: boolean) =>
  isFile ? new Response("not found", { status: 404 }) : new Response("The dashboard isn't built: run npm run build:web.", { status: 503 });
