import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

async function get(path: string) {
  return worker.fetch(new Request(`https://worker.test${path}`), env, createExecutionContext());
}

describe("legal pages", () => {
  it.each([
    ["/privacy", "Privacy Policy"],
    ["/terms", "Terms of Service"],
    ["/data-deletion", "Delete your data"],
    ["/privacy/", "Privacy Policy"],
  ])("%s serves HTML", async (path, heading) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain(`<h1>${heading}</h1>`);
  });

  it("still 404s other paths", async () => {
    expect((await get("/nope")).status).toBe(404);
  });
});
