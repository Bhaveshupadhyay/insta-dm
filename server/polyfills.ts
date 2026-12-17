/**
 * Workers APIs that Node lacks. Import this before anything from src/.
 *
 * crypto.subtle.timingSafeEqual: src/webhook.ts compares the webhook
 * signature with it (a Cloudflare extension of SubtleCrypto).
 */
import { timingSafeEqual } from "node:crypto";

const subtle = crypto.subtle as SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
};

const view = (b: ArrayBuffer | ArrayBufferView) =>
  ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b);

if (!subtle.timingSafeEqual) {
  subtle.timingSafeEqual = (a, b) => {
    const x = view(a);
    const y = view(b);
    if (x.byteLength !== y.byteLength) throw new TypeError("Input buffers must have the same byte length");
    return timingSafeEqual(x, y);
  };
}
