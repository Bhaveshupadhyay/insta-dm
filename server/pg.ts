import pg from "pg";

/**
 * bigint (int8) comes back as a string by default. Our int8 values are
 * millisecond timestamps and COUNT(*), both far below 2^53, and the shared
 * code in src/ expects numbers (as D1 gives), so parse them as numbers. Set on
 * our pools only, so pg-boss's own pool keeps the library defaults.
 */
const types = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (oid === 20) return (v: string) => (v === null ? null : Number(v));
    return pg.types.getTypeParser(oid, format as "text");
  },
};

export function createPool(
  connectionString: string,
  max: number,
  applicationName: string,
  over: Partial<pg.PoolConfig> = {},
): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    application_name: applicationName,
    types: types as pg.CustomTypesConfig,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...over,
  });
  // An idle client losing its connection must not crash the process.
  pool.on("error", (err) => console.error(JSON.stringify({ level: "error", event: "pg.pool_error", error: String(err) })));
  return pool;
}
