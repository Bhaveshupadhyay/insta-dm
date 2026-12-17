// insta.makable.tech: forwards every request to the insta-dm Worker, which lives
// in another Cloudflare account than the makable.tech zone. Deployed by hand in
// the makable.tech account (Workers → makable-insta-proxy). When the app moves to
// the VPS, point ORIGIN there instead.
const ORIGIN = "https://insta-dm.free-pooja-web.workers.dev";

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const target = new URL(url.pathname + url.search, ORIGIN);
    // Body and headers pass through untouched, so webhook signatures still verify.
    return fetch(new Request(target, request), { redirect: "manual" });
  },
};
