# Meta App Review: test, record, submit

Phase 6 of [PRODUCT_PLAN.md](PRODUCT_PLAN.md). Do the parts in order: reviewers repeat what your recording shows, so it has to work for you first.

**Goal:** Advanced Access for `instagram_basic`, `instagram_manage_comments` and `instagram_manage_messages`, on the Makable DM app (`1251014617275139`).

**Before approval, comments don't arrive by themselves.** Meta sends comment notifications only to a Live app with Advanced Access ([webhook setup](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup)). Until then use **Check for new comments** on the Reel's page; otherwise the hourly sweep finds them. Reviewers must use the button too, so it is in their instructions.

## 1. Deploy

On 19 December 2026 `insta.makable.tech` still ran the code from before phase 2 (the login and dashboard answered 404), and the VPS wasn't up. These are the steps for the Worker. They change the live bot of your own account, so do them when you can watch it.

1. Create the new queue and the login secrets. `TOKEN_ENC_KEY` also goes into your password manager: without it every creator has to connect again.
   ```bash
   npx wrangler queues create analyze-reel
   ```
   ```bash
   npx wrangler secret put LOGIN_APP_SECRET
   ```
   ```bash
   openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
   ```
   ```bash
   npx wrangler secret put TOKEN_ENC_KEY
   ```
   `LOGIN_APP_SECRET` is the Makable DM app's secret (App settings → Basic). For `TOKEN_ENC_KEY` paste the output of `openssl rand -base64 32`.
2. Migrate, then deploy. DMs stay off.
   ```bash
   npm run db:migrate:remote
   ```
   ```bash
   npm run deploy
   ```
3. Check the site. Every line must be ✓.
   ```bash
   node scripts/review-check.mjs
   ```
4. Look at which of your own Reels have a DM text: they start sending it in the next step.
   ```bash
   npx wrangler d1 execute insta-dm --remote --command "SELECT media_id, title, dm_template FROM reels WHERE enabled = 1 AND TRIM(dm_template) <> ''"
   ```
5. Set `DMS_ENABLED` to `"true"` in `wrangler.jsonc` and deploy again. It must stay on during the review: the DM is what `instagram_manage_messages` is judged by.

`GEMINI_API_KEY` must belong to a project with billing on. The privacy policy says we use the paid tier, where Google doesn't use the data to improve its products.

## 2. Meta app settings

- [ ] **Business Verification** is complete. Start it first; it can take weeks.
- [ ] App settings → Basic: icon 1024×1024 without any Instagram or Facebook logo, category, contact email, privacy policy `https://insta.makable.tech/privacy`, terms `https://insta.makable.tech/terms`, app domain `insta.makable.tech`, platform **Website**.
- [ ] Redirect URL: `https://insta.makable.tech/auth/instagram/callback`
- [ ] Deauthorize callback: `https://insta.makable.tech/auth/instagram/deauthorize`
- [ ] Data deletion callback: `https://insta.makable.tech/auth/instagram/data-deletion`
- [ ] Webhook: `https://insta.makable.tech/webhook`, with your `WEBHOOK_VERIFY_TOKEN`. Field `comments` only; untick `messages`.
- [ ] The login configuration asks for the three permissions above and nothing else.
- [ ] Support email `support@makable.tech` works: send it a mail from another address.

Leave the app in **Development** mode. Meta says to switch to Live only after the review: a Live app can't use permissions that aren't approved yet, not even for you.

## 3. Test it yourself

You need two Instagram accounts:

- **Creator**: a public professional account that is *not* the server's own (`justmoodbites`), with a role on the Makable DM app. The server's own account takes another path through the code, so it proves nothing here.
- **Fan**: any other account. Give it a role on the app too if step 5 says Instagram didn't tell us who wrote the comment.

Post a Reel on the creator account that says "Comment COURSE and I'll send you the link". Only Reels from the last 6 days are imported.

| # | Do | Must happen |
|---|---|---|
| 1 | In a private window open `https://insta.makable.tech/connect` → Continue with Instagram, cancel at Meta | a page says nothing was changed |
| 2 | Again, and share the creator account | you land on Welcome; under Language choose **Always English** |
| 3 | Open the Reel, wait for "Ready" | summary filled in; the call to action is found |
| 4 | Write the message and link, save and turn on; switch the Reel to "Answering comments" | the preview shows message, link, "Sent automatically" |
| 5 | As the fan comment "can I get the course?"; click **Check for new comments** | "Found 1 new comment"; in seconds "DM sent" |
| 6 | Look at the fan's Instagram: inbox, then message requests | the DM, exactly as in the preview |
| 7 | Wait up to 2 minutes, reload the Reel on Instagram | a public reply under the comment |
| 8 | As the fan comment "course please" again | "Already got the DM", no second DM |
| 9 | As the fan comment "nice video" | a public reply at most, no DM |
| 10 | Settings → Pause, comment as a second fan, check | refused while paused; works after Resume |
| 11 | Remove Makable DM from the creator's business portfolio (Meta Business settings) | the dashboard signs you out and asks to connect; no "callback_unmatched" alert in Slack |
| 12 | Connect again, then Settings → Disconnect and delete | back on /connect, "data are deleted" |

Step 11 matters most: it is the only proof that the ID Meta sends in its callback is the one we store. If the alert comes, fix that before submitting.

If something fails, `npx wrangler tail` shows why while you repeat the step.

These steps also make the successful API call per permission that Meta wants from the last 30 days. It can take 2 days to show; until then "Request advanced access" is greyed out.

## 4. Record

One screen recording per permission: 1080p or better, browser window at most 1440 wide, large cursor, no sound, English everywhere. Add short captions for what isn't obvious. Start each one **signed out** and show the whole login, including Meta's permission screen.

**Every take that shows a DM needs a fan who hasn't had this Reel's DM yet.** Each person gets it once per Reel, so a second take with the same fan and Reel only shows "Already got the DM". Signing in again doesn't change that. Use another fan account or another Reel, also after the test in part 3.

**`instagram_basic`** (about 1 minute)
1. `/connect`, Continue with Instagram, pick the account, approve.
2. The dashboard shows the username and the Reels. *Caption: "Profile and Reels, read with instagram_basic".*
3. Open a Reel: its thumbnail, caption and what we understood.

**`instagram_manage_comments`** (about 2 minutes)
1. Login as above. Open the Reel; show Public replies switched on.
2. On the phone or a second window, the fan comments on the Reel in Instagram.
3. Click Check for new comments. *Caption: "Reads the comment".* It appears under Activity.
4. Activity shows "Replied". Show the reply under the comment **in Instagram**.

**`instagram_manage_messages`** (about 2 minutes)
1. Login as above. Open the Reel; type the message and link, turn it on. *Caption: "The creator writes the message".*
2. A fan who hasn't had this Reel's DM comments "can I get the course?". Click Check for new comments.
3. Activity shows "DM sent". Open the fan's Instagram inbox and show the message arriving. Meta wants the real inbox, not a screenshot.
4. Settings: the switch for "Sent automatically", and Pause.

## 5. Submit

App Review → Permissions and Features → Request advanced access for the three. Each needs its own text; don't paste one into another.

**`instagram_basic`**
> Makable DM helps Instagram creators answer comments on their own Reels. After a creator connects their professional account, we use instagram_basic to read its ID, username, name and profile picture, so the creator can see which account is connected, and to read its recent Reels (caption, thumbnail, link and video). The creator picks a Reel in our dashboard and sets what to send to people who ask for what it offers. We analyse the Reel's caption and video to suggest that offer and to answer questions correctly. Without this permission we could not show the creator their Reels, and they could not choose which one to automate.

**`instagram_manage_comments`**
> We use instagram_manage_comments to read new comments on the Reels the creator has switched on, and to post a short public reply under a comment as the creator. Each comment is checked to see if the person asks for what the Reel offers, asks a question, or writes something else. The creator sees every comment, our decision and our reply on the Reel's Activity list, and chooses how many comments get a reply, or turns replies off. We don't read comments on Reels that are switched off, and we don't hide or delete comments. Without this permission, people who ask for the creator's link would get no answer.

**`instagram_manage_messages`**
> We use instagram_manage_messages to send one private reply to a person who comments on the creator's Reel asking for what it offers, for example "can I get the course?". The creator writes the message and link in our dashboard; AI never writes it. Each person gets it once per Reel, within 7 days of their comment, and it ends with "Sent automatically". If we are not sure that a comment is a request, nothing is sent until the creator approves it on the Review page. We don't read the creator's inbox, send follow-ups or message anyone who didn't comment. There is no custom inbox: if the person answers, the creator replies in Instagram.

**Data handling:** processors are Google (Gemini API), Cloudflare, and the VPS host once you move there. We don't sell data or train models on it. Comments are erased after 90 days; everything is deleted when the creator disconnects.

**Instructions for the reviewer** (App verification):
> 1. Use an Instagram professional account (Business or Creator) that is public and posted a Reel in the last 6 days. Older Reels are not imported, because Instagram only allows private replies for 7 days after a comment. If there is none, post a short Reel with the caption "Comment COURSE and I'll send you the link".
> 2. Open https://insta.makable.tech/connect, click "Continue with Instagram", log in, choose your business portfolio and that account, and approve.
> 3. On the Welcome page choose Language: "Always English" and click "Continue to your Reels".
> 4. Open the Reel. If it isn't listed, click "Check for new Reels". Wait until it shows "Ready" (1–2 minutes). "Needs your video" is fine too.
> 5. Under "Call to action" enter: What you offer: "Free course". Who should get it: "People asking for the course". Your message: "Here is the course!". Link: "https://example.com". Turn on "Send this DM" and save.
> 6. At the top of the page switch on "Answering comments".
> 7. From a second Instagram account, comment on the Reel: "Can I get the course?"
> 8. Under "Activity" click "Check for new comments". Please use this button: comment notifications only start once our app has Advanced Access.
> 9. Within about 30 seconds the comment shows "DM sent", and the message is in the second account's inbox or message requests. Within about 2 minutes a public reply appears under the comment.
> 10. To delete everything: Settings → "Disconnect and delete my data".

Access: no separate login is needed; people sign in with Instagram or Facebook through Meta. Never give Meta your personal password.

## 6. While you wait

- Meta says a decision usually comes within a week; plan for a resubmission.
- Run `node scripts/review-check.mjs` every day. Don't change the app's Basic or Advanced settings: that can need a new review.
- Keep `DMS_ENABLED` on, sending not paused, and Gemini credit available. If Gemini is down, a request waits in Review and the reviewer sees no DM.

**Approved:** switch the app to Live. Comment on the creator's Reel and do *not* press the button: the answer must come by itself within a minute. Then update "Closed alpha" and phase 7.

**Rejected:** read the reviewer's note for each permission, reproduce it with the steps above, fix that, record only that permission again.

Sources (read 19 December 2026): [App Review for the Instagram API](https://developers.facebook.com/documentation/instagram-platform/app-review), [submission walkthrough](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide), [messaging apps for other businesses](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/app-review/apps-for-other-businesses), [Unified Login permissions](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions), [messaging policy](https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy).
