import { env } from "cloudflare:test";
import { vi } from "vitest";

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
    env.DB.prepare("DELETE FROM threads"),
    env.DB.prepare("DELETE FROM ctas"),
  ]);
  await Promise.all(["ig_token", "paused", "ig_usage_high"].map((k) => env.TOKENS.delete(k)));
}

export type Verdict = { choice: string; wants_link: number; like?: number };

/** What the mocked Decisions API says about the comment texts the tests use. */
export function testVerdict(text: string): Verdict {
  if (/^(link|link plz|link\?|bhejo|bhai details bhejo)$/i.test(text)) return { choice: "wants_link", wants_link: 0.95 };
  if (/can you please share the link/i.test(text)) return { choice: "wants_link", wants_link: 0.65 };
  if (/check my profile/i.test(text)) return { choice: "spam", wants_link: 0.01 };
  if (text.includes("?")) return { choice: "question", wants_link: 0.1 };
  return { choice: "other", wants_link: 0.03 };
}

/** env with a Gemini key, so the consumer asks the (mocked) Decisions API. */
export const gemEnv = (over: Record<string, unknown> = {}) => ({ ...env, GEMINI_API_KEY: "gem-key", ...over }) as typeof env;

const urlOf = (input: unknown) => String(input instanceof Request ? input.url : input);

/**
 * Stub fetch: Decisions API calls are answered with `verdict(text)` per
 * comment; every other call goes to `other` (an error if none is given).
 * Use `callsTo(spy, "graph.instagram.com")` to count the rest.
 */
export function stubFetch(
  other?: (url: string, init?: RequestInit) => Response | Promise<Response>,
  verdict: (text: string) => Verdict = testVerdict,
) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.includes("/v1beta/decisions")) {
      const req = JSON.parse(init!.body as string);
      const comments: Record<string, string> = JSON.parse(req.input).comments;
      const answers: Record<string, unknown> = Object.fromEntries(
        Object.entries(comments).map(([k, text]) => {
          const v = verdict(text);
          const rest = (1 - v.wants_link) / 3;
          return [k, { type: "choice", choice: v.choice, probabilities: { wants_link: v.wants_link, other: rest, question: rest, spam: rest }, confidence: 0.9 }];
        }),
      );
      // The like question (l0, l1, …) for each comment: spam isn't liked.
      for (const [k, text] of Object.entries(comments)) {
        if (!req.questions[`l${k.slice(1)}`]) continue; // only answer what was asked
        const v = verdict(text);
        const like = v.like ?? (v.choice === "spam" ? 0.02 : 0.9);
        answers[`l${k.slice(1)}`] = { type: "choice", choice: like >= 0.5 ? "like" : "skip", probabilities: { like, skip: 1 - like }, confidence: 0.9 };
      }
      return Response.json({ answers });
    }
    if (!other) throw new Error(`unexpected fetch ${url}`);
    return other(url, init);
  });
}

export function callsTo(spy: { mock: { calls: unknown[][] } }, part: string) {
  return spy.mock.calls.filter((c) => urlOf(c[0]).includes(part));
}
