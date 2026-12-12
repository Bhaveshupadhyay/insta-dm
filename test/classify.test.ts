import { describe, expect, it } from "vitest";
import { initialClassification, parseKeywords } from "../src/classify";

describe("initialClassification", () => {
  it.each(["link", "I don't need the link", "send", "🔥🔥🔥", "check my profile"])(
    "%j waits for the Decisions API, held in review",
    (t) => {
      expect(initialClassification(t)).toEqual({ label: "review", confidence: null, source: "fallback", unclear: true });
    },
  );

  it.each([null, "", "   "])("%j has nothing to classify → other", (t) => {
    expect(initialClassification(t)).toMatchObject({ label: "other", source: "empty", unclear: false });
  });
});

describe("parseKeywords", () => {
  it("reads a JSON array and ignores bad input", () => {
    expect(parseKeywords('["a","b",3]')).toEqual(["a", "b"]);
    expect(parseKeywords("not json")).toEqual([]);
    expect(parseKeywords(null)).toEqual([]);
  });
});
