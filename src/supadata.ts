/**
 * A Reel's spoken words from Supadata, for Reels Instagram gives no media_url
 * (copyrighted audio). Supadata takes the Reel's public URL, so nothing is
 * downloaded here. Off by default, and for our own account only: see fallbacksOn
 * in fallbacks.ts.
 *
 *   GET https://api.supadata.ai/v1/transcript?url=<permalink>&text=true   (x-api-key)
 *     200 { content, lang }         done
 *     202 { jobId }                 still working: poll GET /v1/transcript/<jobId>
 *                                   until status is completed or failed. The job is
 *                                   charged, so any failure from here on is final.
 *     206 transcript-unavailable    no speech: final
 *     403 / 404                     private, restricted or gone: final
 *     429                           rate limit: wait 5/15/30 s and ask again; out of
 *                                   credits (body has upgradeUrl): the next run
 *     5xx / network                 temporary: the next run tries again
 *
 * Costs 1 credit for existing captions, else 2 credits per minute of video.
 */
import { scriptForPrompt } from "./generate.ts";

const API = "https://api.supadata.ai/v1";
/** AI transcription can take ~100 s before it answers 202. */
const REQUEST_TIMEOUT_MS = 120_000;
const POLL_EVERY_MS = 2_000;
const POLL_MAX = 60; // ~2 min more
/** Waits before asking again after a 429 rate limit (not out of credits). */
const RATE_LIMIT_RETRIES = [5_000, 15_000, 30_000];

/** `final`: asking again won't help (no speech, private, deleted). */
export type SupadataResult = { ok: true; script: string } | { ok: false; error: string; final: boolean };

interface TranscriptBody {
  content?: string | Array<{ text?: string }>;
  jobId?: string;
  status?: string;
  error?: unknown;
}

const FINAL_STATUS = new Set([206, 400, 403, 404]);

function textOf(content: TranscriptBody["content"]): string {
  if (typeof content === "string") return content.trim();
  return (content ?? []).map((c) => c.text ?? "").join(" ").replace(/\s+/g, " ").trim();
}

/** Never throws. */
export async function supadataScript(
  apiKey: string,
  reelUrl: string,
  caption: string | null,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<SupadataResult> {
  const headers = { "x-api-key": apiKey };
  // Once Supadata accepts a job it's charged. Any failure after that is final,
  // so a later run doesn't start (and pay for) another job for the same Reel.
  let jobAccepted = false;
  try {
    // The plan's request rate is low: a second Reel asked right after the first
    // gets 429. Wait and ask again a few times before leaving it to the next run.
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetchImpl(`${API}/transcript?url=${encodeURIComponent(reelUrl)}&text=true`, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status !== 429 || attempt >= RATE_LIMIT_RETRIES.length) break;
      const text = await res.text().catch(() => "");
      // out of monthly credits (body has upgradeUrl): waiting won't help
      if (text.includes("upgradeUrl")) return { ok: false, error: "supadata_out_of_credits", final: false };
      const after = Number(res.headers.get("retry-after"));
      await sleep(after > 0 ? Math.min(after * 1000, 60_000) : RATE_LIMIT_RETRIES[attempt]);
    }
    if (res.status !== 200 && res.status !== 202) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      return { ok: false, error: `supadata_${res.status} ${detail}`.trim(), final: FINAL_STATUS.has(res.status) };
    }
    let body = (await res.json()) as TranscriptBody;

    if (res.status === 202) {
      if (!body.jobId) return { ok: false, error: "supadata_no_job_id", final: false };
      jobAccepted = true;
      const jobUrl = `${API}/transcript/${encodeURIComponent(body.jobId)}`;
      for (let i = 0; ; i++) {
        if (i >= POLL_MAX) return { ok: false, error: "supadata_job_timeout", final: true };
        await sleep(POLL_EVERY_MS);
        const poll = await fetchImpl(jobUrl, { headers, signal: AbortSignal.timeout(10_000) });
        if (!poll.ok) return { ok: false, error: `supadata_poll_${poll.status}`, final: true };
        body = (await poll.json()) as TranscriptBody;
        if (body.status === "completed") break;
        if (body.status === "failed") return { ok: false, error: `supadata_job_failed ${JSON.stringify(body.error ?? null).slice(0, 200)}`, final: true };
      }
    }

    const spoken = textOf(body.content);
    if (!spoken) return { ok: false, error: "supadata_no_speech", final: true };
    const c = caption?.trim();
    const script = scriptForPrompt(c ? `Voiceover: ${spoken}\n\nCaption: ${c}` : `Voiceover: ${spoken}`);
    return script ? { ok: true, script } : { ok: false, error: "supadata_no_speech", final: true };
  } catch (err) {
    return { ok: false, error: `supadata: ${String(err)}`, final: jobAccepted };
  }
}
