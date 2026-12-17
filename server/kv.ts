/**
 * A KVNamespace on Postgres (table `kv`). src/ uses get, put (with
 * expirationTtl or expiration) and delete. Unlike Cloudflare KV this is
 * strongly consistent, which only makes the pause flag and alert cooldowns
 * more exact.
 */
import type pg from "pg";

type GetType = "text" | "json" | "arrayBuffer" | "stream";

export class PgKV {
  constructor(private readonly pool: pg.Pool) {}

  async get(key: string, opts?: GetType | { type?: GetType }): Promise<unknown> {
    const type = typeof opts === "string" ? opts : (opts?.type ?? "text");
    const res = await this.pool.query<{ value: string }>(
      "SELECT value FROM kv WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2)",
      [key, Date.now()],
    );
    const value = res.rows[0]?.value;
    return value === undefined ? null : decode(value, type);
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    opts?: { expirationTtl?: number; expiration?: number },
  ): Promise<void> {
    const text = typeof value === "string" ? value : new TextDecoder().decode(value);
    let expiresAt: number | null = null;
    if (opts?.expirationTtl !== undefined) expiresAt = Date.now() + opts.expirationTtl * 1000;
    else if (opts?.expiration !== undefined) expiresAt = opts.expiration * 1000;
    await this.pool.query(
      `INSERT INTO kv (key, value, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      [key, text, expiresAt],
    );
  }

  async delete(key: string): Promise<void> {
    await this.pool.query("DELETE FROM kv WHERE key = $1", [key]);
  }

  /** Keys by prefix, in key order; cursor is the last key of the previous page. */
  async list(opts: { prefix?: string; limit?: number; cursor?: string | null } = {}) {
    const limit = Math.min(1000, Math.max(1, opts.limit ?? 1000));
    const res = await this.pool.query<{ key: string; expires_at: number | null }>(
      `SELECT key, expires_at FROM kv
       WHERE starts_with(key, $1) AND key > $2 AND (expires_at IS NULL OR expires_at > $3)
       ORDER BY key COLLATE "C" LIMIT $4`,
      [opts.prefix ?? "", opts.cursor ?? "", Date.now(), limit + 1],
    );
    const page = res.rows.slice(0, limit);
    const complete = res.rows.length <= limit;
    return {
      keys: page.map((r) => ({ name: r.key, ...(r.expires_at ? { expiration: Math.floor(Number(r.expires_at) / 1000) } : {}) })),
      list_complete: complete,
      ...(complete ? {} : { cursor: page[page.length - 1].key }),
      cacheStatus: null,
    };
  }

  /** Drop expired keys (the worker runs this with the reconciler). */
  async purgeExpired(now = Date.now()): Promise<number> {
    const res = await this.pool.query("DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at <= $1", [now]);
    return res.rowCount ?? 0;
  }
}

export function kv(pool: pg.Pool): KVNamespace {
  return new PgKV(pool) as unknown as KVNamespace;
}

const DECODERS: Record<string, (value: string) => unknown> = {
  text: (v) => v,
  json: (v) => JSON.parse(v),
  arrayBuffer: (v) => new TextEncoder().encode(v).buffer,
};

/** A stored value in the form KV's get(key, type) returns it. */
function decode(value: string, type: string): unknown {
  const fn = DECODERS[type];
  if (!fn) throw new Error(`kv ${type} reads are not supported`);
  return fn(value);
}
