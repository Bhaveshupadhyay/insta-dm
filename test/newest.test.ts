import { describe, expect, it } from "vitest";
import { newestOnly } from "../web/src/newest";

/** A load that ends when told to. */
function pending() {
  let ok!: (v: string) => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<string>((res, rej) => ((ok = res), (fail = rej)));
  return { get: () => promise, ok, fail };
}

function screen() {
  const loads = newestOnly<string>();
  const shown: unknown[] = [];
  return { shown, replace: loads.replace, load: (get: () => Promise<string>) => loads.load(get, (got) => shown.push("data" in got ? got.data : got.error.message)) };
}

describe("overlapping loads in the dashboard", () => {
  it("an older answer isn't shown, and fails when the newer load fails", async () => {
    const s = screen();
    const [a, b] = [pending(), pending()];
    const results = [s.load(a.get), s.load(b.get)];
    a.ok("old");
    b.fail(new Error("down"));
    expect((await Promise.all(results)).map((e) => e?.message)).toEqual(["down", "down"]);
    expect(s.shown).toEqual(["down"]);
  });

  it("an older failure doesn't count once newer data is shown", async () => {
    const s = screen();
    const [a, b] = [pending(), pending()];
    const results = [s.load(a.get), s.load(b.get)];
    b.ok("new");
    a.fail(new Error("down"));
    expect(await Promise.all(results)).toEqual([null, null]);
    expect(s.shown).toEqual(["new"]);
  });

  it("data that came another way replaces a running load", async () => {
    const s = screen();
    const a = pending();
    const result = s.load(a.get);
    s.replace();
    a.ok("old");
    expect(await result).toBeNull();
    expect(s.shown).toEqual([]);
  });
});
