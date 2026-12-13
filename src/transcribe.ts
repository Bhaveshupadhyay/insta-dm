/**
 * A Reel's script, written by Gemini from the video itself, for public replies.
 *
 * Gemini Files API (a Reel is often over the ~20 MB inline limit):
 *   1. POST /upload/v1beta/files (resumable start) → x-goog-upload-url
 *   2. POST <upload url> (upload, finalize) with the bytes → { file: { name, uri, state } }
 *   3. GET /v1beta/files/<id> until state is ACTIVE (video takes a few seconds)
 *   4. POST /v1beta/models/<model>:generateContent with file_data
 *   5. DELETE the file (it would expire after 48 h anyway)
 *
 * Only generate.ts is imported (with its extension) so scripts can load this in Node.
 */
import { scriptForPrompt } from "./generate.ts";

const API = "https://generativelanguage.googleapis.com";
/** Workers have 128 MB of memory; a 45–90 s Reel is 10–30 MB. */
export const MAX_VIDEO_BYTES = 60 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const GENERATE_TIMEOUT_MS = 90_000;
const DELETE_TIMEOUT_MS = 10_000;
const POLL_EVERY_MS = 2_000;
const POLL_MAX = 30; // ~1 min of processing

export type TranscribeResult = { ok: true; script: string } | { ok: false; error: string };

export const TRANSCRIBE_PROMPT = `This is one of my Instagram Reels. Another AI will read your notes to reply to comments on it, so it must know exactly what the Reel says and shows.

Write, in plain text with no markdown:
Voiceover: every spoken word, exactly, in the script it is spoken in (Devanagari for Hindi).
On screen: any text shown on screen that the voiceover doesn't say. Leave this line out if there is none.
Story: what happens, in one or two lines.
Lesson: the message of the Reel, in one line.

Don't add anything that isn't in the video. Stay under 3,500 characters.`;

/** The script stored when only the caption is known. */
export function captionScript(caption: string | null | undefined): string | null {
  const c = caption?.trim();
  return c ? scriptForPrompt(`Caption: ${c}`) : null;
}

/** Download the Reel's video from its media_url. */
export async function downloadVideo(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; bytes: ArrayBuffer; mime: string } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (err) {
    return { ok: false, error: `download_network: ${String(err)}` };
  }
  if (!res.ok) return { ok: false, error: `download_${res.status}` };
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_VIDEO_BYTES) return { ok: false, error: `too_large:${length}` };
  let bytes: ArrayBuffer;
  try {
    bytes = await res.arrayBuffer(); // the stream can still break after the headers
  } catch (err) {
    return { ok: false, error: `download_body: ${String(err)}` };
  }
  if (bytes.byteLength > MAX_VIDEO_BYTES) return { ok: false, error: `too_large:${bytes.byteLength}` };
  const mime = (res.headers.get("content-type") ?? "video/mp4").split(";")[0].trim();
  return { ok: true, bytes, mime: mime.startsWith("video/") ? mime : "video/mp4" };
}

interface GeminiFile {
  name?: string;
  uri?: string;
  state?: string;
  mimeType?: string;
}

/** Upload, wait for processing, ask for the script, delete. Never throws. */
export async function transcribeVideo(
  apiKey: string,
  model: string,
  video: { bytes: ArrayBuffer; mime: string },
  caption: string | null,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<TranscribeResult> {
  const key = { "x-goog-api-key": apiKey };
  let file: GeminiFile | undefined;
  try {
    // 1–2. resumable upload
    const start = await fetchImpl(`${API}/upload/v1beta/files`, {
      method: "POST",
      headers: {
        ...key,
        "x-goog-upload-protocol": "resumable",
        "x-goog-upload-command": "start",
        "x-goog-upload-header-content-length": String(video.bytes.byteLength),
        "x-goog-upload-header-content-type": video.mime,
        "content-type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: "reel" } }),
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    const uploadUrl = start.headers.get("x-goog-upload-url");
    if (!start.ok || !uploadUrl) return { ok: false, error: `upload_start_${start.status}` };
    const up = await fetchImpl(uploadUrl, {
      method: "POST",
      headers: { "x-goog-upload-offset": "0", "x-goog-upload-command": "upload, finalize" },
      body: video.bytes,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!up.ok) return { ok: false, error: `upload_${up.status}` };
    file = ((await up.json()) as { file?: GeminiFile }).file;
    if (!file?.name || !file.uri) return { ok: false, error: "upload_no_file" };

    // 3. wait for processing
    for (let i = 0; file.state === "PROCESSING" && i < POLL_MAX; i++) {
      await sleep(POLL_EVERY_MS);
      const poll: Response = await fetchImpl(`${API}/v1beta/${file.name}`, { headers: key, signal: AbortSignal.timeout(10_000) });
      if (!poll.ok) return { ok: false, error: `poll_${poll.status}` };
      file = { ...file, ...((await poll.json()) as GeminiFile) };
    }
    if (file.state !== "ACTIVE") return { ok: false, error: `file_${file.state ?? "unknown"}` };

    // 4. ask
    const text = caption?.trim() ? `${TRANSCRIBE_PROMPT}\n\nThe caption I posted it with:\n${caption.trim()}` : TRANSCRIBE_PROMPT;
    const gen = await fetchImpl(`${API}/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { ...key, "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ file_data: { mime_type: video.mime, file_uri: file.uri } }, { text }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 4096 },
      }),
      signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
    });
    if (!gen.ok) return { ok: false, error: `generate_${gen.status} ${(await gen.text().catch(() => "")).slice(0, 200)}` };
    const body = (await gen.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
    const out = (body.candidates?.[0]?.content?.parts ?? [])
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text)
      .join("")
      .replace(/\*\*/g, "")
      .trim();
    // Nothing back (e.g. a blocked prompt): fail, so the caption script stays and is retried.
    if (!out) return { ok: false, error: "empty_output" };
    const script = scriptForPrompt(caption?.trim() ? `${out}\n\nCaption: ${caption.trim()}` : out);
    return script ? { ok: true, script } : { ok: false, error: "empty_output" };
  } catch (err) {
    return { ok: false, error: `transcribe: ${String(err)}` };
  } finally {
    // 5. clean up; ignore failures (files expire after 48 h)
    if (file?.name) {
      await fetchImpl(`${API}/v1beta/${file.name}`, { method: "DELETE", headers: key, signal: AbortSignal.timeout(DELETE_TIMEOUT_MS) }).catch(
        () => undefined,
      );
    }
  }
}
