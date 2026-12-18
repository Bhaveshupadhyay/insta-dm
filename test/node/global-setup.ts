/**
 * Runs once before the Node test run: a fresh database `insta_test` on the
 * Postgres in TEST_PG_ADMIN_URL (a superuser URL), migrated as insta_migrator
 * exactly like production. Tests then connect as insta_app, so the grants are
 * tested too.
 */
import pg from "pg";
import { migrate } from "../../server/migrate";

export const TEST_DB = "insta_test";

export default async function setup() {
  const admin = process.env.TEST_PG_ADMIN_URL;
  if (!admin) throw new Error("TEST_PG_ADMIN_URL is not set (see README: Node tests)");
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  // deploy/postgres/initdb/10-roles.sh, for a container made before it had this role.
  if (!(await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'insta_api'")).rowCount) await client.query("CREATE ROLE insta_api NOLOGIN");
  await client.query("GRANT insta_api TO insta_app WITH INHERIT FALSE, SET TRUE");
  await client.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await client.query(`CREATE DATABASE ${TEST_DB}`);
  await client.end();

  const url = new URL(admin);
  url.pathname = `/${TEST_DB}`;
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  // What deploy/postgres/initdb/10-roles.sh does for the real database.
  await db.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await db.query(`ALTER SCHEMA public OWNER TO insta_migrator`);
  await db.query(`GRANT CREATE ON DATABASE ${TEST_DB} TO insta_migrator`);
  await db.end();

  url.username = "insta_migrator";
  url.password = process.env.TEST_MIGRATOR_PASSWORD ?? "devmig";
  await migrate({ url: url.toString(), dir: "server/migrations" });
}
