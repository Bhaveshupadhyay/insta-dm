// Public pages Meta App Review asks for: Privacy Policy, Terms of Service and
// user data deletion instructions (docs/PRODUCT_PLAN.md §6.3). They describe the
// product as planned (multi-creator, Unified Login), not only today's single account.

const PRODUCT = "Makable DM";
const OPERATOR = "Makable";
const CONTACT = "support@makable.tech";
const UPDATED = "19 December 2026";

const page = (title: string, body: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${PRODUCT}</title>
<style>
  body { font: 16px/1.6 system-ui, -apple-system, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #1a1a1a; }
  h1 { font-size: 28px; margin-bottom: 4px; }
  h2 { font-size: 19px; margin-top: 32px; }
  .meta { color: #666; font-size: 14px; }
  nav { margin-top: 48px; padding-top: 16px; border-top: 1px solid #ddd; font-size: 14px; }
  nav a { margin-right: 16px; }
</style>
</head>
<body>
<h1>${title}</h1>
<p class="meta">${PRODUCT}, operated by ${OPERATOR}. Last updated ${UPDATED}.</p>
${body}
<nav><a href="/privacy">Privacy Policy</a><a href="/terms">Terms of Service</a><a href="/data-deletion">Delete your data</a></nav>
</body>
</html>`;

const PRIVACY = page(
  "Privacy Policy",
  `
<p>${PRODUCT} helps Instagram creators answer comments on their Reels. A creator connects their Instagram professional account; when someone comments asking for what the creator offers, we send that person one private reply with the creator's own message, and may post a short public reply.</p>

<h2>Who this covers</h2>
<p><strong>Creators</strong> who connect an Instagram account, and <strong>commenters</strong>: people who comment on a connected creator's posts.</p>

<h2>What we collect</h2>
<ul>
  <li><strong>From creators</strong>, when they log in with Instagram or Facebook: Instagram user ID, username, name, profile picture, the ID of the business portfolio they connect, an access token, and the creator's posts (captions, thumbnails, links, and the video for analysis). Settings the creator enters: call-to-action text, the message to send, links, and reply preferences.</li>
  <li><strong>From commenters</strong>: the comment text, the commenter's Instagram user ID and username, the time, and which post it was on. We receive these only because the creator connected their account.</li>
  <li><strong>What we generate</strong>: a summary of each post, a label for each comment (for example "wants the offer", "question", "spam"), and the replies we sent.</li>
</ul>
<p>We do not read the creator's inbox. We do not collect passwords, payment details, or anything from accounts that have not connected.</p>

<h2>How we use it</h2>
<ul>
  <li>To understand each post and the offer it makes.</li>
  <li>To decide whether a comment is asking for that offer, and to send the creator's message as one private reply to that comment.</li>
  <li>To write and post short public replies in the creator's voice, when the creator turns this on.</li>
  <li>To show the creator their posts, comments and activity in their dashboard.</li>
  <li>To keep the service safe and working: rate limits, spam checks, error logs.</li>
</ul>
<p>Data is used only to run that creator's automations. We do not sell, rent or share it for advertising, and we do not use it to train AI models.</p>

<h2>Service providers</h2>
<ul>
  <li><strong>Meta Platforms</strong> (Instagram API), to read posts and comments and send replies.</li>
  <li><strong>Google</strong> (Gemini API, paid tier), to analyse posts, label comments and draft public replies. Google processes this data on our behalf and does not use it to improve its products.</li>
  <li><strong>Cloudflare</strong> and our hosting provider, to run and protect the service and store backups.</li>
</ul>

<h2>How long we keep it</h2>
<ul>
  <li>Comment text and commenter usernames: deleted after 90 days. We keep counts (for example, how many replies were sent) without the text.</li>
  <li>The Instagram user ID of people who got a private reply: while the account stays connected, so that nobody gets the same message twice.</li>
  <li>Post analysis and creator settings: while the account stays connected.</li>
  <li>When a creator disconnects or removes the app from Instagram or from their Meta business portfolio, we stop processing at once and delete their data within 30 days.</li>
  <li>Backups roll over within 14 days.</li>
</ul>

<h2>Security</h2>
<p>Access tokens are encrypted at rest and never logged. Each creator can see only their own data. Connections use HTTPS.</p>

<h2>Your choices and rights</h2>
<ul>
  <li><strong>Creators</strong> can pause automations, disconnect, or delete all their data at any time; see <a href="/data-deletion">Delete your data</a>.</li>
  <li><strong>Commenters</strong> can ask us to delete their comments and username from our systems by writing to ${CONTACT} with their Instagram username. Deleting a comment on Instagram does not by itself remove our copy, so please write to us too.</li>
  <li>Anyone can ask what data we hold about them, or ask us to correct it, at ${CONTACT}. We answer within 30 days.</li>
</ul>

<h2>Children</h2>
<p>The service is for creators aged 18 or over. We do not knowingly collect data from children.</p>

<h2>Changes</h2>
<p>We will update the date above when this policy changes, and tell connected creators in their dashboard about important changes.</p>

<h2>Contact</h2>
<p>${OPERATOR}, ${CONTACT}</p>
`,
);

const TERMS = page(
  "Terms of Service",
  `
<p>These terms apply when you connect an Instagram account to ${PRODUCT}. By connecting, you agree to them.</p>

<h2>The service</h2>
<p>${PRODUCT} reads comments on your Instagram posts, decides with AI which ones ask for what you offer, sends those people one private reply with the message you wrote, and can post short public replies for you. It is a pilot and may change or stop.</p>

<h2>Your account</h2>
<ul>
  <li>You must be 18 or over and connect an Instagram professional account (Business or Creator) that you own or are allowed to manage.</li>
  <li>You can pause, disconnect, or delete your data at any time.</li>
</ul>

<h2>Your content and responsibility</h2>
<ul>
  <li>You write the private reply message and choose its links. We add a short line saying it was sent automatically, unless you turn that off; where the law requires you to say so, keep it on. You are responsible for them and for what you offer.</li>
  <li>Public replies are written by AI in your voice. You can turn them off. Check them from time to time.</li>
  <li>You give us permission to process your posts and the comments on them only to run the service for you.</li>
  <li>You must follow Instagram's Terms of Use, Community Guidelines and Platform Terms. Do not use the service for spam, misleading offers, or anything illegal.</li>
</ul>

<h2>Limits</h2>
<ul>
  <li>Instagram limits how many replies can be sent and for how long after a comment. Some comments may get no reply.</li>
  <li>AI can be wrong. We aim to send a private reply only when we are confident, but we do not guarantee every decision.</li>
  <li>We may pause an account that breaks these terms or Instagram's rules, or that puts the service at risk.</li>
</ul>

<h2>No warranty</h2>
<p>The service is provided "as is". To the extent the law allows, we are not liable for indirect or consequential losses, or for actions Instagram takes on your account.</p>

<h2>Privacy</h2>
<p>How we handle data is described in the <a href="/privacy">Privacy Policy</a>.</p>

<h2>Changes</h2>
<p>We may update these terms and will change the date above. Continuing to use the service after a change means you accept it.</p>

<h2>Contact</h2>
<p>${OPERATOR}, ${CONTACT}</p>
`,
);

const DELETION = page(
  "Delete your data",
  `
<h2>If you connected your Instagram account</h2>
<p>Any of these deletes your data:</p>
<ol>
  <li>Sign in at <a href="/app/settings">insta.makable.tech/app/settings</a> and choose <strong>Disconnect and delete</strong>.</li>
  <li>Remove ${PRODUCT} from the apps connected to your Meta business portfolio (in Meta Business settings), or from <strong>Settings → Website permissions → Apps and websites</strong> in Instagram. We stop at once and delete your data.</li>
  <li>Email ${CONTACT} from your account's contact address, or with your Instagram username, asking us to delete your data.</li>
</ol>
<p>We delete your account, access token, settings, post analysis, and the comments and replies we stored, within 30 days. Backups roll over within 14 days after that.</p>

<h2>If you commented on a creator's post</h2>
<p>Email ${CONTACT} with your Instagram username and we will delete your comments and username from our systems within 30 days.</p>
`,
);

const PAGES: Record<string, string> = { "/privacy": PRIVACY, "/terms": TERMS, "/data-deletion": DELETION };

/** Serves a legal page, or null when the path isn't one. */
export function handleLegal(pathname: string): Response | null {
  const html = PAGES[pathname.replace(/\/$/, "")];
  if (!html) return null;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" },
  });
}
