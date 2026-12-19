import { describe, expect, it } from "vitest";
import synthetic from "../fixtures/eval-comments.json";
import offers from "../fixtures/eval-offers.json";
import real from "../fixtures/eval-real.json";

// scripts/eval.mjs scores these against the live Decisions API. Here we only
// check the files are well formed, so a bad edit fails fast and offline.
const sets = {
  "eval-comments.json": [{ id: "-", keywords: [], comments: synthetic.comments }],
  "eval-real.json": real.reels,
  "eval-offers.json": offers.reels,
};

describe.each(Object.entries(sets))("%s", (_name, reels) => {
  it("has a text, a boolean wants_link and a kind on every comment", () => {
    for (const reel of reels) {
      expect(Array.isArray(reel.keywords)).toBe(true);
      for (const c of reel.comments as Array<Record<string, unknown>>) {
        expect(typeof c.text, JSON.stringify(c)).toBe("string");
        expect(typeof c.wants_link, JSON.stringify(c)).toBe("boolean");
        expect(typeof c.kind, JSON.stringify(c)).toBe("string");
        if (c.count !== undefined) expect(Number.isInteger(c.count) && (c.count as number) >= 1).toBe(true);
      }
    }
  });

  it("has no duplicate texts within a Reel (use count instead)", () => {
    for (const reel of reels) {
      const texts = reel.comments.map((c: { text: string }) => c.text);
      expect(texts.filter((t: string, i: number) => texts.indexOf(t) !== i)).toEqual([]);
    }
  });

  it("has both requests and non-requests", () => {
    const all = reels.flatMap((r: { comments: Array<{ wants_link: boolean }> }) => r.comments);
    expect(all.some((c) => c.wants_link)).toBe(true);
    expect(all.some((c) => !c.wants_link)).toBe(true);
  });
});
