/**
 * Videos for Gemini, through its Files API:
 *   1. POST /upload/v1beta/files (resumable start) → x-goog-upload-url
 *   2. POST <upload url> once per chunk (upload), the last one "upload, finalize" → { file }
 *   3. GET /v1beta/files/<id> until state is ACTIVE (video takes a few seconds)
 *   4. DELETE the file once analysed (it would expire after 48 h anyway)
 *
 * A video is streamed from its source straight to Gemini, one chunk in memory
 * at a time, and never stored by us. Nothing here throws.
 */
const API = "https://generativelanguage.googleapis.com";
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
/** Gemini takes chunks in multiples of 256 KB (its upload granularity is 8 MB). */
export const CHUNK_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 3 * 60_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const POLL_EVERY_MS = 2_000;
const POLL_MAX = 45; // ~1.5 min of processing

/**
 * transient: worth trying again later (a refused request too: a wrong key or
 * model name is ours to fix meanwhile). unusable: this video will never work,
 * so ask the creator for a file or a script.
 */
export type FailureKind = "transient" | "unusable";
export interface Failure {
  ok: false;
  kind: FailureKind;
  error: string;
}
export const failure = (kind: FailureKind, error: string): Failure => ({ ok: false, kind, error });

/** A file Gemini holds. Kept on the Reel's row (analysis_upload) for a creator's upload. */
export interface GeminiFile {
  name: string;
  uri: string;
  mime: string;
}

/** Open the Reel's media_url. The URL expires, so a refusal is worth retrying with a fresh one. */
export async function openVideo(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; body: ReadableStream<Uint8Array>; mime: string } | Failure> {
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (err) {
    return failure("transient", `download_network: ${String(err)}`);
  }
  const drop = () => res.body?.cancel().catch(() => undefined);
  if (!res.ok || !res.body) {
    await drop();
    return failure("transient", `download_${res.status}`);
  }
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_VIDEO_BYTES) {
    await drop();
    return failure("unusable", `too_large:${length}`);
  }
  const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  return { ok: true, body: res.body as ReadableStream<Uint8Array>, mime: mime.startsWith("video/") ? mime : "video/mp4" };
}

/** Stream a video to Gemini. The source is read one chunk at a time and cancelled on failure. */
export async function uploadVideo(
  apiKey: string,
  body: ReadableStream<Uint8Array>,
  mime: string,
  fetchImpl: typeof fetch = fetch,
  chunkBytes = CHUNK_BYTES,
): Promise<{ ok: true; file: GeminiFile } | Failure> {
  const reader = body.getReader();
  const stop = async (f: Failure) => {
    await reader.cancel().catch(() => undefined);
    return f;
  };
  let uploadUrl: string | null;
  try {
    const start = await fetchImpl(`${API}/upload/v1beta/files`, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "x-goog-upload-protocol": "resumable",
        "x-goog-upload-command": "start",
        "x-goog-upload-header-content-type": mime,
        "content-type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: "reel" } }),
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    uploadUrl = start.headers.get("x-goog-upload-url");
    if (!start.ok) return stop(failure("transient", `upload_start_${start.status}`));
    if (!uploadUrl) return stop(failure("transient", "upload_no_url"));
  } catch (err) {
    return stop(failure("transient", `upload_start: ${String(err)}`));
  }

  const send = (bytes: Uint8Array, offset: number, command: string) =>
    fetchImpl(uploadUrl, {
      method: "POST",
      headers: { "x-goog-upload-offset": String(offset), "x-goog-upload-command": command },
      body: bytes as Uint8Array<ArrayBuffer>,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  const giveUp = async (f: Failure) => {
    await fetchImpl(uploadUrl, { method: "POST", headers: { "x-goog-upload-command": "cancel" }, signal: AbortSignal.timeout(10_000) }).catch(
      () => undefined,
    );
    return stop(f);
  };

  const chunk = new Uint8Array(chunkBytes);
  let filled = 0;
  let offset = 0;
  try {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (err) {
        return giveUp(failure("transient", `download_body: ${String(err)}`));
      }
      if (next.done) break;
      let data = next.value;
      if (offset + filled + data.byteLength > MAX_VIDEO_BYTES) {
        return giveUp(failure("unusable", `too_large:over ${MAX_VIDEO_BYTES}`));
      }
      while (data.byteLength > 0) {
        // Flush only when more bytes are waiting, so the last chunk is the one that finalizes.
        if (filled === chunkBytes) {
          const res = await send(chunk, offset, "upload");
          if (!res.ok) return giveUp(failure("transient", `upload_${res.status}`));
          await res.body?.cancel();
          offset += filled;
          filled = 0;
        }
        const take = data.subarray(0, chunkBytes - filled);
        chunk.set(take, filled);
        filled += take.byteLength;
        data = data.subarray(take.byteLength);
      }
    }
    if (offset + filled === 0) return giveUp(failure("unusable", "empty_video"));
    const res = await send(chunk.subarray(0, filled), offset, "upload, finalize");
    if (!res.ok) return giveUp(failure("transient", `upload_${res.status}`));
    const file = ((await res.json()) as { file?: { name?: string; uri?: string } }).file;
    if (!file?.name || !file.uri) return failure("transient", "upload_no_file");
    return { ok: true, file: { name: file.name, uri: file.uri, mime } };
  } catch (err) {
    return giveUp(failure("transient", `upload: ${String(err)}`));
  }
}

/** Wait until Gemini has processed the video. */
export async function waitForFile(
  apiKey: string,
  file: GeminiFile,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ ok: true } | Failure> {
  try {
    for (let i = 0; i < POLL_MAX; i++) {
      const res = await fetchImpl(`${API}/v1beta/${file.name}`, {
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(10_000),
      });
      // Files expire after 48 h; Gemini answers 403 for one that is gone.
      if (res.status === 403 || res.status === 404) return failure("unusable", "file_expired");
      if (!res.ok) return failure("transient", `poll_${res.status}`);
      const { state } = (await res.json()) as { state?: string };
      if (state === "ACTIVE") return { ok: true };
      if (state === "FAILED") return failure("unusable", "file_failed");
      await sleep(POLL_EVERY_MS);
    }
    return failure("transient", "file_still_processing");
  } catch (err) {
    return failure("transient", `poll: ${String(err)}`);
  }
}

/** Best effort: a file we fail to delete expires after 48 h. */
export async function deleteFile(apiKey: string, name: string, fetchImpl: typeof fetch = fetch) {
  await fetchImpl(`${API}/v1beta/${name}`, {
    method: "DELETE",
    headers: { "x-goog-api-key": apiKey },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}
