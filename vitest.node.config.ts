/**
 * The same test suite on Node + Postgres (the VPS runtime), through the shims
 * in test/node/. Needs TEST_PG_ADMIN_URL, a superuser URL of a Postgres made
 * from deploy/postgres (it has the insta_migrator and insta_app roles):
 *
 *   TEST_PG_ADMIN_URL=postgres://postgres:devsuper@localhost:55432/postgres npm run test:node
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:test": here("./test/node/cloudflare-test.ts"),
      "cloudflare:workers": here("./test/node/cloudflare-workers.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // e2e.test.ts relies on workerd consuming the queue by itself; test/node/server.test.ts covers that path here.
    exclude: ["test/e2e.test.ts", "node_modules/**"],
    globalSetup: ["./test/node/global-setup.ts"],
    // One database for every file: run files one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
