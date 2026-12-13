/**
 * Classification types and the first step: deciding whether a comment needs
 * the Decisions API at all.
 *
 * No keyword matching decides a DM. A keyword says nothing about intent
 * ("I don't need the link" contains "link"), so every comment with text goes
 * to the Decisions API (src/decisions.ts), which judges what the commenter
 * wants. The Reel's keywords are passed to it only as context: the phrase the
 * Reel asked people to comment.
 */

export type Label = "wants_link" | "question" | "spam" | "other" | "review";

export interface Classification {
  label: Label;
  confidence: number | null;
  source: "decisions" | "fallback" | "manual" | "empty";
  /** True until the Decisions API (or its fallback) has labelled the comment. */
  unclear: boolean;
  /** Probability this is a comment to like (Decisions API); unset = not asked. */
  like?: number | null;
}

/**
 * Before the Decisions API: a comment with no text is `other` (nothing to
 * ask about); everything else waits for the API, as `review` so that a
 * missed step can never turn into a DM.
 */
export function initialClassification(text: string | null): Classification {
  if (!text || !text.trim()) return { label: "other", confidence: null, source: "empty", unclear: false };
  return { label: "review", confidence: null, source: "fallback", unclear: true };
}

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
