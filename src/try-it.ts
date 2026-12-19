/**
 * "Try it" on a Reel's page (docs/PRODUCT_PLAN.md, 5.3): what a comment would
 * get, from the same classifier, prompts and validator as the real thing
 * (src/consumer.ts, src/replies.ts). Nothing is sent, posted or stored.
 */
import type { Account } from "./accounts";
import { HttpError } from "./admin";
import type { ApiTry } from "./api-types";
import { initialClassification, parseKeywords, reelContext, type Classification } from "./classify";
import { recentReplies, savedCta } from "./db";
import { decide } from "./decisions";
import { withFooter } from "./dm-text";
import { generateReply, parseModelList, type ReplyKind } from "./generate";
import { log } from "./log";
import { replyContext, replyKind } from "./replies";
import { dmsEnabled, type CtaRow, type Env, type ReelRow } from "./types";

interface Attempt {
  reel: ReelRow;
  /** The DM as saved, whether it is switched on or not; "" when there is none. */
  message: string;
  comment: string;
}

export async function tryComment(env: Env, acct: Account, attempt: Attempt): Promise<ApiTry> {
  const { reel, message, comment } = attempt;
  const cls = await classify(env, reel, await savedCta(env.DB, reel.media_id), comment);
  const asks = cls.label === "wants_link" || cls.label === "review";
  const verdict = !message || !asks ? "no" : cls.label === "wants_link" ? "send" : "review";
  return {
    label: cls.label,
    confidence: cls.confidence,
    exact: cls.source === "keyword",
    dm: { verdict, text: verdict === "no" ? null : withFooter(message, acct.dmFooter) },
    dm_off: asks ? dmOff(env, reel, message) : null,
    reply: await reply(env, acct, attempt, { label: cls.label, verdict }),
  };
}

async function classify(env: Env, reel: ReelRow, cta: CtaRow | null, comment: string): Promise<Classification> {
  const first = initialClassification(comment, parseKeywords(cta?.strict_keywords));
  if (!first.unclear) return first;
  const out = await decide(env.GEMINI_API_KEY!, reelContext(reel, cta), [{ id: "try", text: comment }]);
  const r = out.ok ? out.results.get("try") : undefined;
  if (!r) {
    log("warn", "try.decisions_failed", { media_id: reel.media_id, error: out.ok ? "no answer" : out.error });
    throw new HttpError(502, "We couldn't check this comment right now. Please try again in a minute.");
  }
  return { label: r.label, confidence: r.confidence, source: "decisions", unclear: false };
}

/** Why a request gets no DM today, whatever the verdict. */
function dmOff(env: Env, reel: ReelRow, message: string): ApiTry["dm_off"] {
  if (!message) return "no_message";
  if (!reel.dm_template.trim()) return "reel";
  return dmsEnabled(env) ? null : "server";
}

async function reply(env: Env, acct: Account, { reel, comment }: Attempt, { label, verdict }: { label: string; verdict: ApiTry["dm"]["verdict"] }): Promise<ApiTry["reply"]> {
  if (reel.public_reply_rate <= 0) return { text: null, why: "off" };
  if (verdict === "review") return { text: null, why: "review" };
  const kind: ReplyKind | null = replyKind(verdict === "send" ? "sent" : "skipped", label, comment, acct.username);
  if (!kind) return { text: null, why: label === "spam" ? "spam" : "tags" };
  const written = await generateReply(
    env.GEMINI_API_KEY,
    env.GEMMA_MODEL,
    replyContext(acct, kind, { ...reel, text: comment, username: null }, null),
    await recentReplies(env, acct.id, 20),
    fetch,
    parseModelList(env.REPLY_BACKUP_MODELS),
  );
  if (written.source !== "none") return { text: written.text, why: null };
  log("warn", "try.no_reply", { media_id: reel.media_id, reason: written.reason });
  return { text: null, why: "failed" };
}
