import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            IG_APP_SECRET: "test-app-secret",
            WEBHOOK_VERIFY_TOKEN: "test-verify-token",
            IG_USER_ID: "17840000000000000",
            ADMIN_TOKEN: "test-admin-token",
            LOGIN_APP_ID: "test-login-app",
            LOGIN_APP_SECRET: "test-login-secret",
            LOGIN_CONFIG_ID: "test-login-config",
            SESSION_SECRET: "test-session-secret",
            TOKEN_ENC_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            // wrangler.jsonc ships with DMs off; the DM path is still tested.
            DMS_ENABLED: "true",
            LIKES_ENABLED: "true",
            // wrangler.jsonc ships live; tests opt into live mode case by case.
            DRY_RUN: "true",
            // Tests are written against graph.instagram.com; facebook-host tests set it themselves.
            IG_GRAPH_HOST: "",
            FB_APP_ID: "",
            // .dev.vars may hold real keys for `wrangler dev` and the eval
            // scripts; tests must never call Gemini, Supadata, the downloader,
            // Telegram or Slack for real.
            // Tests that need a key set it themselves and mock fetch.
            GEMINI_API_KEY: "",
            TELEGRAM_BOT_TOKEN: "",
            TELEGRAM_CHAT_ID: "",
            SLACK_WEBHOOK_URL: "",
            REEL_FALLBACKS_ENABLED: "",
            SUPADATA_API_KEY: "",
            DOWNLOADER_URL: "",
            DOWNLOADER_TOKEN: "",
            DOWNLOADER_ACCESS_ID: "",
            DOWNLOADER_ACCESS_SECRET: "",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      // test/node/ is the Node + Postgres suite (vitest.node.config.ts).
      exclude: ["test/node/**", "node_modules/**"],
      testTimeout: 20_000,
    },
  };
});
