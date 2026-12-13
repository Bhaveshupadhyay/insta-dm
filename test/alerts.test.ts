import { createExecutionContext, createMessageBatch, createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { notify } from "../src/alerts";
import { CRON_DAILY } from "../src/cron";
import worker from "../src/index";
import type { Env } from "../src/types";

const SLACK = "https://hooks.slack.com/services/T000/B000/XXXX";

type FetchSpy = MockInstance<typeof fetch>;

function slackCalls(spy: FetchSpy): { text: string }[] {
  return spy.mock.calls.filter(([u]) => String(u) === SLACK).map(([, init]) => JSON.parse(init?.body as string));
}

describe("alerts", () => {
  let spy: FetchSpy;
  const e = { ...env, SLACK_WEBHOOK_URL: SLACK } as Env;

  beforeEach(async () => {
    spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const keys = await env.TOKENS.list({ prefix: "alert_cooldown:" });
    await Promise.all(keys.keys.map((k) => env.TOKENS.delete(k.name)));
  });
  afterEach(() => vi.restoreAllMocks());

  it("posts to the Slack webhook when SLACK_WEBHOOK_URL is set", async () => {
    await notify(e, "test.event", "something broke");
    const [body] = slackCalls(spy);
    expect(body.text).toBe(":rotating_light: insta-dm: something broke\n`test.event`");
  });

  it("sends nothing when no channel is configured", async () => {
    await notify(env as Env, "test.event", "something broke");
    expect(spy).not.toHaveBeenCalled();
  });

  it("sends to Slack and Telegram when both are set", async () => {
    await notify({ ...e, TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "1" } as Env, "test.event", "hi", {}, "info");
    expect(slackCalls(spy)[0].text).toMatch(/^:information_source: insta-dm: hi/);
    expect(spy.mock.calls.some(([u]) => String(u).includes("api.telegram.org"))).toBe(true);
  });

  it("sends a throttled alert once per cooldown, per key", async () => {
    await notify(e, "test.rate", "rate limited", {}, { cooldownS: 600 });
    await notify(e, "test.rate", "rate limited", {}, { cooldownS: 600 });
    await notify(e, "test.other", "other", {}, { cooldownS: 600 });
    expect(slackCalls(spy).map((b) => b.text.split("\n")[0])).toEqual([
      ":rotating_light: insta-dm: rate limited",
      ":rotating_light: insta-dm: other",
    ]);
  });

  it("only backs off briefly when every delivery failed", async () => {
    spy.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await notify(e, "test.rate", "rate limited", {}, { cooldownS: 1800 });
    // The short backoff is stored, not the 30-minute cooldown: list() exposes expiration.
    const [entry] = (await env.TOKENS.list({ prefix: "alert_cooldown:test.rate" })).keys;
    expect(entry.expiration! - Date.now() / 1000).toBeLessThanOrEqual(61);
  });

  it("holds the full cooldown after a delivery succeeded", async () => {
    await notify(e, "test.rate", "rate limited", {}, { cooldownS: 1800 });
    const [entry] = (await env.TOKENS.list({ prefix: "alert_cooldown:test.rate" })).keys;
    expect(entry.expiration! - Date.now() / 1000).toBeGreaterThan(1700);
  });

  it("never throws when Slack is down", async () => {
    spy.mockRejectedValue(new Error("network"));
    await expect(notify(e, "test.event", "x")).resolves.toBeUndefined();
  });

  it("alerts when a cron handler crashes, and still fails the invocation", async () => {
    const broken = { ...e, DB: undefined } as unknown as Env;
    await expect(
      worker.scheduled(createScheduledController({ cron: CRON_DAILY, scheduledTime: Date.now() }), broken, createExecutionContext()),
    ).rejects.toThrow();
    expect(slackCalls(spy).map((b) => b.text)).toContainEqual(expect.stringMatching(/Unhandled error in cron "30 3 \* \* \*"/));
  });

  it("alerts when messages land in a dead-letter queue", async () => {
    const batch = createMessageBatch("replies-dlq", [
      { id: "d1", timestamp: Date.now(), attempts: 6, body: { comment_id: "c-1" } },
      { id: "d2", timestamp: Date.now(), attempts: 6, body: { comment_id: "c-2" } },
    ]);
    await worker.queue(batch, e, createExecutionContext());
    expect(slackCalls(spy)[0].text).toMatch(/2 message\(s\) gave up after all retries and landed in replies-dlq/);
  });
});
