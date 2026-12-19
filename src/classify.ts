/**
 * Classification types and the first step: deciding whether a comment needs
 * the Decisions API at all.
 *
 * A keyword inside a comment says nothing about intent ("I don't need the
 * link" contains "link"), so comments go to the Decisions API
 * (src/decisions.ts), which judges what the commenter wants. The Reel's
 * keywords are passed to it only as context: the phrase the Reel asked people
 * to comment.
 *
 * The exception is ctas.strict_keywords, empty unless the creator fills it in:
 * a comment that is one of them and nothing else is a request without asking.
 */
import type { ReelContext } from "./decisions";
import type { CtaRow, ReelRow } from "./types";

export type Label = "wants_link" | "question" | "spam" | "other" | "review";

export interface Classification {
  label: Label;
  confidence: number | null;
  source: "decisions" | "fallback" | "manual" | "empty" | "keyword";
  /** True until the Decisions API (or its fallback) has labelled the comment. */
  unclear: boolean;
  /** Probability this is a comment to like (Decisions API); unset = not asked. */
  like?: number | null;
}

/**
 * Before the Decisions API: a comment with no text is `other` (nothing to
 * ask about), and an exact-match keyword is a request; everything else waits
 * for the API, as `review` so that a missed step can never turn into a DM.
 */
export function initialClassification(text: string | null, strictKeywords: string[] = []): Classification {
  if (!text || !text.trim()) return { label: "other", confidence: null, source: "empty", unclear: false };
  if (isStrictKeyword(text, strictKeywords)) return { label: "wants_link", confidence: 1, source: "keyword", unclear: false };
  return { label: "review", confidence: null, source: "fallback", unclear: true };
}

/** Letters and digits only, in lower case: "Course!! 🙏" → "course". Empty for emoji or punctuation alone. */
export const keywordForm = (s: string): string =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\uFE00-\uFE0F\u20E3\u200B-\u200D]/gu, "") // left over from emoji, and invisible
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

/** Is the whole comment one of the keywords? Case, emoji and punctuation don't matter; any other word does. */
export function isStrictKeyword(text: string, keywords: string[]): boolean {
  if (!keywords.length || /@[\p{L}\p{N}_]/u.test(text)) return false; // "@course" tags someone
  const said = keywordForm(text);
  return said !== "" && keywords.some((k) => keywordForm(k) === said);
}

/** What the Decisions API is told about a Reel: its saved call to action, if it has one. */
export const reelContext = (reel: Pick<ReelRow, "title" | "keywords">, cta: Pick<CtaRow, "offer" | "intent"> | null): ReelContext => ({
  title: reel.title,
  requestPhrases: parseKeywords(reel.keywords),
  offer: cta?.offer,
  intent: cta?.intent,
});

/** Parse a Reel's keywords column (JSON array); bad JSON means no keywords. */
export function parseKeywords(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}
