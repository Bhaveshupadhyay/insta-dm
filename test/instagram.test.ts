import { describe, expect, it } from "vitest";
import { classifyIgError, graphHost, isRefreshableIgToken, parseUsagePct } from "../src/instagram";

describe("classifyIgError", () => {
  it.each([
    [400, 4, undefined, "Application request limit reached", "rate_limited"],
    [400, 17, undefined, "User request limit reached", "rate_limited"],
    [400, 32, undefined, "Page request limit reached", "rate_limited"],
    [400, 613, undefined, "Calls within one hour exceeded", "rate_limited"],
    [429, undefined, undefined, "Too many requests", "rate_limited"],
    [401, 190, 463, "Error validating access token: Session has expired", "auth"],
    [403, 10, undefined, "Application does not have permission", "permission"],
    [403, 200, undefined, "Permissions error", "permission"],
    [500, undefined, undefined, "Internal error", "transient"],
    [503, 2, undefined, "Service temporarily unavailable", "transient"],
    [400, 100, 33, "Object with ID does not exist", "permanent"],
    [400, 551, undefined, "This person isn't available right now", "permanent"],
    [400, 10900, undefined, "Activity already replied to", "already_sent"],
  ] as const)("%i code %s → %s", (status, code, subcode, message, expected) => {
    expect(classifyIgError(status, code, subcode, message)).toBe(expected);
  });
});

describe("parseUsagePct", () => {
  it("takes the highest number across both headers", () => {
    const h = new Headers({
      "x-app-usage": JSON.stringify({ call_count: 12, total_time: 5, total_cputime: 3 }),
      "x-business-use-case-usage": JSON.stringify({
        "1784": [{ type: "instagram", call_count: 85, total_time: 10, estimated_time_to_regain_access: 999 }],
      }),
    });
    expect(parseUsagePct(h)).toBe(85);
  });
  it("returns undefined without headers", () => {
    expect(parseUsagePct(new Headers())).toBeUndefined();
  });
});

describe("graphHost", () => {
  it("sends Unified/Facebook-login tokens to graph.facebook.com and Instagram-login ones to graph.instagram.com", () => {
    expect(graphHost("EAAfxyz")).toBe("https://graph.facebook.com");
    expect(graphHost("IGAAxyz")).toBe("https://graph.instagram.com");
    expect(graphHost(null)).toBe("https://graph.instagram.com");
    expect(isRefreshableIgToken("EAAfxyz")).toBe(false);
    expect(isRefreshableIgToken("IGAAxyz")).toBe(true);
  });
});
