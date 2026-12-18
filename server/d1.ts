/**
 * A D1Database on Postgres, so src/ runs unchanged on the VPS.
 *
 * Only the parts src/ and the tests use: prepare().bind().first/all/run,
 * batch() (one transaction) and exec(). SQL is written once, in the dialect
 * both SQLite and Postgres accept; this only turns `?` placeholders into $1, $2…
 */
import type pg from "pg";

type Value = unknown;

// One token at a time: a '…' string or "…" name ('' and "" are escapes, an
// unclosed one runs to the end), a line comment, a block comment, or a `?`.
const TOKENS = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\?/g;

/** `?` → `$n`, leaving string literals, quoted identifiers and comments alone. */
export function toPgPlaceholders(sql: string): string {
  let n = 0;
  return sql.replace(TOKENS, (token) => (token === "?" ? `$${++n}` : token));
}

/** D1 stores booleans as 1/0 and refuses undefined; mirror that. */
function toParam(v: Value): Value {
  if (v === undefined) throw new TypeError("D1_TYPE_ERROR: undefined is not a supported bind value");
  if (typeof v === "boolean") return v ? 1 : 0;
  return v;
}

interface Queryable {
  query(text: string, values?: unknown[]): Promise<pg.QueryResult>;
}

function meta(res: pg.QueryResult, started: number) {
  return {
    changes: res.command === "SELECT" ? 0 : (res.rowCount ?? 0),
    rows_read: res.rows.length,
    rows_written: res.command === "SELECT" ? 0 : (res.rowCount ?? 0),
    last_row_id: 0,
    changed_db: res.command !== "SELECT",
    duration: Date.now() - started,
    size_after: 0,
  };
}

export class PgStatement {
  constructor(
    private readonly db: PgD1,
    readonly sql: string,
    readonly params: Value[] = [],
  ) {}

  bind(...values: Value[]): PgStatement {
    return new PgStatement(this.db, this.sql, values.map(toParam));
  }

  /** Runs on `on` (a transaction's client) or the pool. */
  async execute(on?: Queryable): Promise<pg.QueryResult> {
    const run = (q: Queryable) => q.query(toPgPlaceholders(this.sql), this.params as unknown[]);
    if (on) return run(on);
    return this.db.tenant ? this.db.transaction(run) : run(this.db.pool);
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const res = await this.execute();
    const row = res.rows[0];
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }

  async all<T = Record<string, unknown>>() {
    const started = Date.now();
    const res = await this.execute();
    return { success: true as const, results: res.rows as T[], meta: meta(res, started) };
  }

  async run<T = Record<string, unknown>>() {
    const started = Date.now();
    const res = await this.execute();
    return { success: true as const, results: res.rows as T[], meta: meta(res, started) };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const res = await this.execute();
    return res.rows.map((r) => Object.values(r)) as T[];
  }
}

/** Whose rows a dashboard request may touch. */
export interface Tenant {
  accountId: string;
  /** The server's own account, whose Reels have no owner. */
  ownAccountId: string;
}

/** The role the dashboard's statements run as (server/migrations/006_multi_account.sql). */
export const TENANT_ROLE = "insta_api";

/** LOCAL, so the pooled connection is insta_app again after COMMIT or ROLLBACK. */
async function limitTo(client: Queryable, t: Tenant) {
  await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.own_account_id', $2, true)", [t.accountId, t.ownAccountId]);
  await client.query(`SET LOCAL ROLE ${TENANT_ROLE}`);
}

export class PgD1 {
  constructor(
    readonly pool: pg.Pool,
    /** Set: every statement runs as insta_api, limited to this account's rows. */
    readonly tenant?: Tenant,
  ) {}

  prepare(sql: string): PgStatement {
    return new PgStatement(this, sql);
  }

  /** All statements in one transaction, like D1's batch(). */
  async batch(statements: PgStatement[]) {
    return this.transaction(async (client) => {
      const out = [];
      for (const s of statements) {
        const started = Date.now();
        const res = await s.execute(client);
        out.push({ success: true as const, results: res.rows, meta: meta(res, started) });
      }
      return out;
    });
  }

  async transaction<T>(fn: (client: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (this.tenant) await limitTo(client, this.tenant);
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async exec(sql: string) {
    if (this.tenant) throw new Error("exec() is not supported on one account's database");
    const res = await this.pool.query(sql);
    const results = Array.isArray(res) ? res : [res];
    return { count: results.length, duration: 0 };
  }

  withSession() {
    return this;
  }

  dump(): Promise<ArrayBuffer> {
    throw new Error("dump() is not supported on Postgres");
  }
}

/** The adapter, typed as the binding src/ expects. */
export function d1(pool: pg.Pool): D1Database {
  return new PgD1(pool) as unknown as D1Database;
}

/** One account's rows and no others, whatever the SQL says: row-level security does it. */
export function tenantD1(pool: pg.Pool, tenant: Tenant): D1Database {
  return new PgD1(pool, tenant) as unknown as D1Database;
}
