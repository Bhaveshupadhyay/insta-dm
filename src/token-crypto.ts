/**
 * Connected accounts' access tokens, encrypted at rest (docs/PRODUCT_PLAN.md, 1.5):
 * AES-256-GCM with TOKEN_ENC_KEY, which lives outside the database and its backups.
 * The account's ID is authenticated with the token, so a value copied into another
 * account's row doesn't decrypt there.
 *
 * Stored as "enc:v1:<iv>:<ciphertext>", base64. A value without the prefix is a
 * token saved before encryption: it still works, and the reconciler encrypts it.
 */
import { log } from "./log";
import type { Env } from "./types";

const PREFIX = "enc:v1:";
const IV_BYTES = 12;

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function keyBytes(env: Env): Uint8Array<ArrayBuffer> | null {
  try {
    const raw = fromBase64(env.TOKEN_ENC_KEY?.trim() ?? "");
    return raw.byteLength === 32 ? raw : null;
  } catch {
    return null;
  }
}

/** TOKEN_ENC_KEY is set, and is 32 bytes in base64. */
export const tokenKeySet = (env: Env): boolean => keyBytes(env) !== null;

async function importKey(env: Env, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const raw = keyBytes(env);
  if (!raw) throw new Error("TOKEN_ENC_KEY is missing or isn't 32 bytes in base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [usage]);
}

const params = (igUserId: string, iv: Uint8Array<ArrayBuffer>) => ({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(igUserId) });

export async function encryptToken(env: Env, igUserId: string, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(params(igUserId, iv), await importKey(env, "encrypt"), new TextEncoder().encode(token));
  return `${PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(sealed))}`;
}

/** Throws when the key is missing or wrong: that is our mistake, never a reason to pause the account. */
export async function decryptToken(env: Env, igUserId: string, stored: string): Promise<string> {
  if (!stored.startsWith(PREFIX)) return stored;
  const key = await importKey(env, "decrypt");
  const [iv, sealed] = stored.slice(PREFIX.length).split(":");
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt(params(igUserId, fromBase64(iv)), key, fromBase64(sealed)));
  } catch {
    throw new Error(`the access token of account ${igUserId} can't be decrypted: is TOKEN_ENC_KEY the key it was saved with?`);
  }
}

/** Encrypt tokens saved before there was a key. Returns how many. */
export async function encryptStoredTokens(env: Env): Promise<number> {
  if (!tokenKeySet(env)) return 0;
  const { results } = await env.DB.prepare(`SELECT ig_user_id, access_token FROM accounts WHERE access_token NOT LIKE '${PREFIX}%'`)
    .all<{ ig_user_id: string; access_token: string }>();
  for (const a of results) {
    // Only if it is still that token: the creator may be connecting again right now.
    await env.DB.prepare("UPDATE accounts SET access_token = ? WHERE ig_user_id = ? AND access_token = ?")
      .bind(await encryptToken(env, a.ig_user_id, a.access_token), a.ig_user_id, a.access_token)
      .run();
  }
  if (results.length) log("info", "accounts.tokens_encrypted", { count: results.length });
  return results.length;
}
