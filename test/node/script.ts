import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Runs one of scripts/ on the test database, as the schema owner. */
export function runScript(name: string, ...args: string[]) {
  const url = new URL(process.env.TEST_PG_ADMIN_URL!);
  url.pathname = "/insta_test";
  url.username = "insta_migrator";
  url.password = process.env.TEST_MIGRATOR_PASSWORD ?? "devmig";
  return promisify(execFile)(process.execPath, [`scripts/${name}`, ...args], { env: { ...process.env, MIGRATOR_DATABASE_URL: url.toString() } });
}
