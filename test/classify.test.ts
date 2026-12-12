import { describe, expect, it } from "vitest";
import { classifyByKeywords, isSpam, normalize, parseKeywords } from "../src/classify";

const label = (t: string, kw: string[] = []) => classifyByKeywords(t, kw).label;

describe("normalize", () => {
  it("lowercases, drops emoji/punctuation and squashes repeated letters", () => {
    expect(normalize("LINKKK!!! 🔥🔥")).toBe("link");
    expect(normalize("plzzz   send")).toBe("plz send");
    expect(normalize("Bhejoooo bhai")).toBe("bhejo bhai");
  });
});

describe("classifyByKeywords", () => {
  it.each([
    "link",
    "Link plz",
    "linkkk 🙏",
    "LNK",
    "details?",
    "bhai details bhejo",
    "bhej do yaar",
    "mujhe bhi chahiye",
    "pdf please",
    "plz send",
    "Interested!!",
    "me",
    "Me 🙋‍♂️",
    "dm",
  ])("short request %j → wants_link", (t) => {
    const c = classifyByKeywords(t, []);
    expect(c).toMatchObject({ label: "wants_link", confidence: 1, source: "keyword", unclear: false });
  });

  it("uses the Reel's own keywords", () => {
    expect(label("recipe", ["recipe"])).toBe("wants_link");
    expect(label("recipe")).toBe("other");
  });

  it("sends long comments with a keyword to review", () => {
    const c = classifyByKeywords("I watched this three times, can you please share the link with me", []);
    expect(c).toMatchObject({ label: "review", unclear: true });
  });

  it("does not treat 'me' inside a sentence as a request", () => {
    expect(label("love me some coffee")).toBe("other");
  });

  it("labels questions without keywords as question (unclear)", () => {
    expect(classifyByKeywords("which camera do you use?", [])).toMatchObject({ label: "question", unclear: true });
  });

  it("labels praise as other", () => {
    expect(label("amazing video bhai")).toBe("other");
  });

  it("treats empty or single-emoji comments as other, not unclear", () => {
    expect(classifyByKeywords("🔥", [])).toMatchObject({ label: "other", unclear: false });
    expect(classifyByKeywords(null, [])).toMatchObject({ label: "other", unclear: false });
  });

  it.each([
    "check my profile for more",
    "DM for promo 💯",
    "collab?",
    "get it at www.example.com",
    "visit https://spam.example",
    "cheapfollowers.xyz",
    "🔥🔥🔥🔥",
    "send link check my bio",
  ])("spam %j → spam, even with a keyword", (t) => {
    expect(label(t)).toBe("spam");
    expect(isSpam(t)).toBe(true);
  });
});

describe("parseKeywords", () => {
  it("reads a JSON array and ignores bad input", () => {
    expect(parseKeywords('["a","b",3]')).toEqual(["a", "b"]);
    expect(parseKeywords("not json")).toEqual([]);
    expect(parseKeywords(null)).toEqual([]);
  });
});
