import { log } from "./log";
import type { Env } from "./types";

/** KV key prefix for alert cooldowns (in the TOKENS namespace). */
const COOLDOWN_PREFIX = "alert_cooldown:";
/** KV's shortest expirationTtl; also how long to wait after every destination failed. */
const MIN_COOLDOWN_S = 60;

export interface NotifyOptions {
  level?: "info" | "error";
  /**
   * Send at most one message per `throttleKey` per this many seconds (still
   * logged every time). For alerts that can fire once per queued message,
   * such as rate limits. KV is eventually consistent, so a burst across
   * isolates may let a few duplicates through.
   */
  cooldownS?: number;
  /** Defaults to the event name. */
  throttleKey?: string;
}

/**
 * Tell the owner something needs attention. Always logs; also posts to Slack
 * when SLACK_WEBHOOK_URL is set and to Telegram when TELEGRAM_BOT_TOKEN and
 * TELEGRAM_CHAT_ID are set. Never throws.
 */
export async function notify(
  env: Env,
  event: string,
  text: string,
  fields: Record<string, unknown> = {},
  levelOrOptions: "info" | "error" | NotifyOptions = "error",
) {
  const opts: NotifyOptions = typeof levelOrOptions === "string" ? { level: levelOrOptions } : levelOrOptions;
  const level = opts.level ?? "error";
  log(level, event, { ...fields, alert: level === "error", text });

  const slack = Boolean(env.SLACK_WEBHOOK_URL);
  const telegram = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  if (!slack && !telegram) return;
  const key = opts.throttleKey ?? event;
  if (opts.cooldownS && (await inCooldown(env, key))) return;

  const message = `insta-dm: ${text}`;
  const sent = await Promise.all([
    slack ? sendSlack(env.SLACK_WEBHOOK_URL!, event, message, level) : false,
    telegram ? sendTelegram(env.TELEGRAM_BOT_TOKEN!, env.TELEGRAM_CHAT_ID!, message) : false,
  ]);
  // Hold the full cooldown only once someone was told; if every destination
  // failed, back off briefly so a later event can reach a recovered one.
  if (opts.cooldownS) await startCooldown(env, key, sent.some(Boolean) ? opts.cooldownS : MIN_COOLDOWN_S);
}

/** True if this key alerted recently. Fails open. */
async function inCooldown(env: Env, key: string): Promise<boolean> {
  try {
    return (await env.TOKENS.get(COOLDOWN_PREFIX + key)) !== null;
  } catch (err) {
    log("warn", "alerts.cooldown_failed", { key, error: String(err) });
    return false;
  }
}

async function startCooldown(env: Env, key: string, cooldownS: number) {
  try {
    await env.TOKENS.put(COOLDOWN_PREFIX + key, String(Date.now()), {
      expirationTtl: Math.max(MIN_COOLDOWN_S, Math.ceil(cooldownS)),
    });
  } catch (err) {
    log("warn", "alerts.cooldown_failed", { key, error: String(err) });
  }
}

/** True when Slack accepted the message. */
async function sendSlack(url: string, event: string, text: string, level: "info" | "error"): Promise<boolean> {
  const icon = level === "error" ? ":rotating_light:" : ":information_source:";
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `${icon} ${text}`.slice(0, 3900) + `\n\`${event}\`` }),
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) return true;
    log("warn", "alerts.slack_failed", { status: res.status });
  } catch (err) {
    log("warn", "alerts.slack_failed", { error: String(err) });
  }
  return false;
}

/** True when Telegram accepted the message. */
async function sendTelegram(token: string, chatId: string, text: string): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000) }),
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) return true;
    log("warn", "alerts.telegram_failed", { status: res.status });
  } catch (err) {
    log("warn", "alerts.telegram_failed", { error: String(err) });
  }
  return false;
}
