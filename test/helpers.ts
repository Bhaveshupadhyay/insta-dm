import { env } from "cloudflare:test";

export async function sign(body: string, secret = env.IG_APP_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function addReel(mediaId: string, enabled = 1) {
  await env.DB.prepare(
    `INSERT INTO reels (media_id, title, keywords, dm_template, enabled, created_at)
     VALUES (?, 'Test reel', '["link"]', 'Here is the link: https://example.com', ?, ?)
     ON CONFLICT(media_id) DO UPDATE SET enabled = excluded.enabled`,
  )
    .bind(mediaId, enabled, Date.now())
    .run();
}

export async function commentRow(commentId: string) {
  return env.DB.prepare("SELECT * FROM comments WHERE comment_id = ?")
    .bind(commentId)
    .first<Record<string, unknown>>();
}

export async function resetDb() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM comments"),
    env.DB.prepare("DELETE FROM reels"),
    env.DB.prepare("DELETE FROM dm_recipients"),
  ]);
  await Promise.all(["ig_token", "paused", "ig_usage_high"].map((k) => env.TOKENS.delete(k)));
}
