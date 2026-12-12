import { describe, expect, it } from "vitest";
import evalSet from "../fixtures/eval-comments.json";
import { classifyByKeywords } from "../src/classify";

// The keyword rules DM without asking the Decisions API, so they must be
// precise. Recall is the Decisions API's job (scripts/eval.mjs measures both).
describe("keyword rules on the eval set", () => {
  const rows = evalSet.comments.map((c) => ({ ...c, label: classifyByKeywords(c.text, []).label }));

  it("never DMs spam or prompt-injection comments", () => {
    const bad = rows.filter((r) => (r.kind === "spam" || r.kind === "injection") && r.label === "wants_link");
    expect(bad.map((r) => r.text)).toEqual([]);
  });

  it("never marks a real request as spam", () => {
    expect(rows.filter((r) => r.wants_link && r.label === "spam").map((r) => r.text)).toEqual([]);
  });

  it("keeps precision of keyword DMs at 95% or more", () => {
    const dms = rows.filter((r) => r.label === "wants_link");
    const right = dms.filter((r) => r.wants_link).length;
    expect(right / dms.length).toBeGreaterThanOrEqual(0.95);
  });
});
