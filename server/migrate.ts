/**
 * Schema setup, run as insta_migrator (the owner) before api and worker start:
 *   1. server/migrations/*.sql, each once, in order, in a transaction;
 *   2. pg-boss's schema, its queues and the cron schedules;
 *   3. grants for insta_app (DML only) and autovacuum settings on pg-boss's
 *      job tables (section 1.5 of docs/PRODUCT_PLAN.md).
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PgBoss } from "pg-boss";
import type pg from "pg";
import { log } from "../src/log";
import { createPool } from "./pg";
import { createQueues, CRON_QUEUE, CRONS } from "./queues";

export const APP_ROLE = "insta_app";
export const BOSS_SCHEMA = "pgboss";

const MIGRATION_LOCK = "SELECT pg_advisory_xact_lock(hashtext('insta-dm:migrations'))";

export async function runSqlMigrations(pool: pg.Pool, dir: string): Promise<string[]> {
  // Created under the lock, so two migrators starting on an empty database don't race.
  await inLockedTransaction(pool, "schema_migrations", (client) =>
    client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const file of files) {
    await inLockedTransaction(pool, file, async (client) => {
      const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (done.rowCount !== 0) return;
      await client.query(await readFile(join(dir, file), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      applied.push(file);
    });
  }
  return applied;
}

/** One transaction holding the migration lock: one migrator at a time, even if two containers start together. */
async function inLockedTransaction(pool: pg.Pool, what: string, fn: (client: pg.PoolClient) => Promise<unknown>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(MIGRATION_LOCK);
    await fn(client);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw new Error(`migration ${what} failed: ${String(err)}`);
  } finally {
    client.release();
  }
}

/** DML for the app role, now and for tables created later by the migrator. */
async function grantApp(pool: pg.Pool, appRole: string) {
  const r = `"${appRole.replace(/"/g, '""')}"`;
  for (const schema of ["public", BOSS_SCHEMA]) {
    await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${r}`);
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${r}`);
    await pool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${r}`);
    await pool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${r}`);
    await pool.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE, SELECT ON SEQUENCES TO ${r}`);
  }
  await pool.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${BOSS_SCHEMA} TO ${r}`);
  await pool.query(`REVOKE ALL ON schema_migrations FROM ${r}`);
}

/** Section 1.5: vacuum pg-boss's job tables early (they're updated all day). */
async function tuneJobTables(pool: pg.Pool) {
  const { rows } = await pool.query<{ t: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS t
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind = 'r' AND (c.relname = 'job' OR c.relname LIKE 'j%' OR c.relname LIKE 'job%')`,
    [BOSS_SCHEMA],
  );
  for (const { t } of rows) {
    await pool.query(`ALTER TABLE ${t} SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.01)`);
  }
  return rows.map((r) => r.t);
}

export async function migrate(opts: { url: string; dir: string; appRole?: string; schedule?: boolean }) {
  const pool = createPool(opts.url, 2, "insta-dm-migrate");
  const boss = new PgBoss({ connectionString: opts.url, schema: BOSS_SCHEMA, max: 2, supervise: false, schedule: false, migrate: true });
  boss.on("error", (err) => log("error", "pgboss.error", { error: String(err) }));
  try {
    const applied = await runSqlMigrations(pool, opts.dir);
    await boss.start();
    await createQueues(boss);
    if (opts.schedule !== false) {
      for (const { key, cron } of CRONS) await boss.schedule(CRON_QUEUE, cron, { cron }, { key, tz: "UTC" });
    }
    const tuned = await tuneJobTables(pool);
    await grantApp(pool, opts.appRole ?? APP_ROLE);
    log("info", "migrate.done", { applied, tuned_job_tables: tuned });
    return applied;
  } finally {
    await boss.stop({ graceful: false, close: true }).catch(() => undefined);
    await pool.end();
  }
}
