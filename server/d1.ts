/**
 * A D1Database on Postgres, so src/ runs unchanged on the VPS.
 *
 * Only the parts src/ and the tests use: prepare().bind().first/all/run,
 * batch() (one transaction) and exec(). SQL is written once, in the dialect
 * both SQLite and Postgres accept; this only turns `?` placeholders into $1, $2…
 */
import type pg from "pg";

type Value = unknown;

/** `?` → `$n`, leaving string literals, quoted identifiers and comments alone. */
export function toPgPlaceholders(sql: string): string {
  let out = "";
  let n = 0;
  let i = 0;
  while (i < sql.length) {
    const end = skipLiteral(sql, i);
    if (end > i) {
      out += sql.slice(i, end);
      i = end;
    } else {
      out += sql[i] === "?" ? `$${++n}` : sql[i];
      i++;
    }
  }
  return out;
}

/** If a quoted string or a comment starts at `i`, the index just past it; otherwise `i`. */
function skipLiteral(sql: string, i: number): number {
  const two = sql.slice(i, i + 2);
  if (sql[i] === "'" || sql[i] === '"') return closing(sql, i, sql[i]);
  if (two === "--") return untilOrEnd(sql, "\n", i, 0);
  if (two === "/*") return untilOrEnd(sql, "*/", i + 2, 2);
  return i;
}

/** Index of `marker` (searched from `from`) plus `extra`, or the end of the string. */
function untilOrEnd(sql: string, marker: string, from: number, extra: number): number {
  const at = sql.indexOf(marker, from);
  return at === -1 ? sql.length : at + extra;
}

/** Index just past the quote that closes the one at `start` ('' and "" are escapes). */
function closing(sql: string, start: number, q: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === q) {
      if (sql[i + 1] === q) i += 2;
      else return i + 1;
    } else i++;
  }
  return sql.length;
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
    return (on ?? this.db.pool).query(toPgPlaceholders(this.sql), this.params as unknown[]);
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

export class PgD1 {
  constructor(readonly pool: pg.Pool) {}

  prepare(sql: string): PgStatement {
    return new PgStatement(this, sql);
  }

  /** All statements in one transaction, like D1's batch(). */
  async batch(statements: PgStatement[]) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const out = [];
      for (const s of statements) {
        const started = Date.now();
        const res = await s.execute(client);
        out.push({ success: true as const, results: res.rows, meta: meta(res, started) });
      }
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
