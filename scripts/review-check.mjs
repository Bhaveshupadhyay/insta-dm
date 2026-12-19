/**
 * Is the deployed app ready for Meta's reviewers (docs/APP_REVIEW.md)? Only looks: it
 * signs nobody in, sends nothing and changes nothing.
 *
 *   node scripts/review-check.mjs [https://insta.makable.tech]
 */
const ORIGIN = new URL(process.argv[2] ?? "https://insta.makable.tech").origin;
const get = (path, init) => fetch(ORIGIN + path, { redirect: "manual", signal: AbortSignal.timeout(15_000), ...init });

/** Throws what is wrong. */
function need(ok, problem) {
  if (!ok) throw new Error(problem);
}

async function shows(path, ...texts) {
  const res = await get(path);
  need(res.status === 200, `answers ${res.status}, not 200`);
  const html = await res.text();
  for (const t of texts) need(html.includes(t), `the page doesn't have “${t}”`);
}

/** Meta's callback URLs must exist, and must refuse a request Meta didn't sign. */
async function refusesUnsigned(path) {
  const res = await get(path, { method: "POST", body: new URLSearchParams({ signed_request: "not.signed" }) });
  need(res.status === 400, `answers ${res.status}, not 400 (404: not deployed, 503: login settings missing)`);
}

const CHECKS = {
  "server is up": () => shows("/health", "ok"),
  "privacy policy": () => shows("/privacy", "Privacy Policy", "90 days", "Google"),
  "terms of service": () => shows("/terms", "Terms of Service"),
  "data deletion instructions": () => shows("/data-deletion", "Delete your data"),
  "connect page with the login button": () => shows("/connect", "Continue with Instagram", 'href="/privacy"', 'href="/terms"'),
  "login goes to Meta with this site's address": async () => {
    const res = await get("/auth/instagram");
    need(res.status === 302, `answers ${res.status}, not a redirect`);
    const to = new URL(res.headers.get("location"));
    need(to.hostname === "www.facebook.com", `goes to ${to.hostname}`);
    for (const p of ["client_id", "config_id", "state"]) need(to.searchParams.get(p), `${p} is missing`);
    const back = to.searchParams.get("redirect_uri");
    need(back === `${ORIGIN}/auth/instagram/callback`, `Meta would send people back to ${back}`);
  },
  "dashboard is built": () => shows("/app", '<div id="root">'),
  "dashboard data needs a sign-in": async () => {
    const { status } = await get("/api/me");
    need(status === 401, `answers ${status}, not 401`);
  },
  "deauthorize callback": () => refusesUnsigned("/auth/instagram/deauthorize"),
  "data deletion callback": () => refusesUnsigned("/auth/instagram/data-deletion"),
  "webhook refuses unsigned events": async () => {
    const { status } = await get("/webhook", { method: "POST", body: "{}" });
    need(status === 401, `answers ${status}, not 401`);
  },
};

const results = await Promise.all(
  Object.entries(CHECKS).map(([name, run]) => run().then(() => ({ name }), (e) => ({ name, problem: e.message }))),
);
console.log(`${ORIGIN}\n`);
for (const { name, problem } of results) console.log(problem ? `✗ ${name}: ${problem}` : `✓ ${name}`);
const failed = results.filter((r) => r.problem).length;
console.log(failed ? `\n${failed} of ${results.length} failed. Don't submit yet.` : "\nAll good. Now the manual tests in docs/APP_REVIEW.md.");
process.exit(failed ? 1 : 0);
