/**
 * Step 1 of classification: keyword and spam rules, no AI call.
 * Phase 3 sends the `unclear` results to the Gemini Decisions API.
 */

export type Label = "wants_link" | "question" | "spam" | "other" | "review";

export interface Classification {
  label: Label;
  confidence: number | null;
  source: "keyword" | "decisions" | "fallback" | "manual";
  /** True when the rules couldn't decide; Phase 3 asks the Decisions API about these. */
  unclear: boolean;
}

/** Common ways people ask for the link, in English and Hinglish. */
export const DEFAULT_KEYWORDS = [
  "link",
  "lnk",
  "details",
  "detail",
  "send",
  "dm",
  "guide",
  "pdf",
  "bhej",
  "bhejo",
  "bhej do",
  "chahiye",
  "plz send",
  "please send",
  "interested",
  "info",
  "share karo",
  "share kro",
];

/** Keywords that count only when they are the whole comment ("me", "me 🙋"). */
const WHOLE_COMMENT_KEYWORDS = ["me", "me too", "mee"];

const SHORT_MAX_WORDS = 6;

const SPAM_PHRASES = [
  "check my profile",
  "check my bio",
  "visit my profile",
  "dm for promo",
  "dm for promotion",
  "promo",
  "collab",
  "follow for follow",
  "follow back",
  "earn money",
  "earn daily",
];

const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|in|net|org|io|ly|me|co|xyz|link|site|shop|app)\b)/i;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;

/**
 * Lowercase, drop emojis and punctuation, and squash repeated letters
 * ("Linkkk!!" → "link", "plzzz" → "plz"). Keywords go through the same
 * squash, so "need" and "ned" match each other consistently.
 */
export function normalize(text: string): string {
  return squash(
    text
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

function squash(s: string): string {
  return s.replace(/(\p{L})\1+/gu, "$1");
}

function hasPhrase(normText: string, phrase: string): boolean {
  const p = normalize(phrase);
  if (!p) return false;
  return ` ${normText} `.includes(` ${p} `);
}

export function isSpam(text: string): boolean {
  if (URL_RE.test(text)) return true;
  if (text.includes("@") && /@\w{3,}/.test(text) && /follow|profile|dm|check/i.test(text)) return true;
  const emojis = text.match(EMOJI_RE) ?? [];
  if (!LETTER_OR_DIGIT_RE.test(text) && emojis.length >= 3) return true;
  const norm = normalize(text);
  return SPAM_PHRASES.some((p) => hasPhrase(norm, p));
}

/**
 * Keyword rules from section 6 of the plan:
 * - spam patterns → spam
 * - short comment (≤ 6 words) with a keyword → wants_link, confidence 1.0
 * - longer comment with a keyword → unclear (review until Phase 3)
 * - question mark, no keyword → question, unclear
 * - anything else → other, unclear
 */
export function classifyByKeywords(text: string | null, reelKeywords: string[]): Classification {
  const raw = text ?? "";
  if (isSpam(raw)) return { label: "spam", confidence: 1, source: "keyword", unclear: false };

  const norm = normalize(raw);
  if (!norm) return { label: "other", confidence: null, source: "keyword", unclear: false };

  const words = norm.split(" ").length;
  if (WHOLE_COMMENT_KEYWORDS.some((k) => normalize(k) === norm)) {
    return { label: "wants_link", confidence: 1, source: "keyword", unclear: false };
  }

  const keywords = [...reelKeywords, ...DEFAULT_KEYWORDS];
  const hit = keywords.some((k) => hasPhrase(norm, k));
  if (hit && words <= SHORT_MAX_WORDS) {
    return { label: "wants_link", confidence: 1, source: "keyword", unclear: false };
  }
  if (hit) return { label: "review", confidence: null, source: "keyword", unclear: true };
  if (raw.includes("?")) return { label: "question", confidence: null, source: "keyword", unclear: true };
  return { label: "other", confidence: null, source: "keyword", unclear: true };
}

/** Parse a Reel's keywords column (JSON array); bad JSON means no extra keywords. */
export function parseKeywords(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}
