import { log } from "./log";
import type { Env } from "./types";

/**
 * Tell the owner something needs attention. Always logs; also sends a
 * Telegram message when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
 * Never throws.
 */
export async function notify(
  env: Env,
  event: string,
  text: string,
  fields: Record<string, unknown> = {},
  level: "info" | "error" = "error",
) {
  log(level, event, { ...fields, alert: level === "error", text });
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: `insta-dm: ${text}`.slice(0, 4000) }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) log("warn", "alerts.telegram_failed", { status: res.status });
  } catch (err) {
    log("warn", "alerts.telegram_failed", { error: String(err) });
  }
}
