/**
 * Your voice for public replies. Edit this file: the persona, the example
 * replies (they're what make Gemma's Hinglish sound like you) and the
 * fallback templates used when Gemma is unavailable or its reply fails
 * the validator.
 *
 * No value imports here, so scripts can load it in Node.
 */

export type ReplyKind = "dm_sent" | "question" | "other";
export type Lang = "hinglish" | "english";

export const PERSONA = `You reply to comments on your own Instagram Reels as the creator.
Tone: warm, casual, a little playful, like talking to a friend. Never salesy.`;

/** 8–10 replies in your own voice. Replace these with real ones of yours. */
export const EXAMPLE_REPLIES: Array<{ comment: string; reply: string }> = [
  { comment: "link plz", reply: "Bhej diya, DMs check karo 📩" },
  { comment: "details bhejo bhai", reply: "Done bhai, inbox dekho!" },
  { comment: "Can I get the list?", reply: "Sent it to your DMs, enjoy!" },
  { comment: "me", reply: "Check your requests, it's there 💌" },
  { comment: "amazing video", reply: "Thank you so much, means a lot!" },
  { comment: "bohot badhiya", reply: "Thank you yaar ❤️" },
  { comment: "which month is best to visit?", reply: "October to March is perfect weather!" },
  { comment: "kitne din ka trip tha?", reply: "4 din ka tha, kaafi tha sab cover karne ke liye" },
  { comment: "Is breakfast included?", reply: "Depends on the stay, DM me and I'll tell you" },
  { comment: "Goa ❤️", reply: "Always 🌴" },
];

/** Hand-written replies used when Gemma can't be used. 15–20 per kind, both languages. */
export const FALLBACK_TEMPLATES: Record<ReplyKind, Record<Lang, string[]>> = {
  dm_sent: {
    english: [
      "Check your DMs 📩",
      "Sent! Check your inbox",
      "Just sent it to you, check DMs",
      "It's in your DMs now",
      "Done, check your messages 💌",
      "Sent it over, enjoy!",
      "Check your requests folder, it's there",
      "Check your inbox, it's waiting for you",
      "Sent you the details!",
      "Your DMs have it now",
      "Dropped it in your DMs",
      "All yours, check DMs",
      "Sent, let me know if it helps",
      "Check message requests, sent it!",
      "Delivered to your inbox 📬",
      "There you go, check DMs",
      "Just messaged you!",
      "On its way to your DMs",
    ],
    hinglish: [
      "DMs check karo 📩",
      "Bhej diya, inbox dekho",
      "Done! DM mein hai",
      "Bhej diya yaar, check karo",
      "Inbox mein hai, dekh lo 💌",
      "Message requests check karo, wahan hai",
      "Sent! DMs dekho",
      "Bhej diya bhai",
      "DM kar diya, check karo",
      "Ho gaya, inbox check karo",
      "Details bhej di hai",
      "DM mein mil jayega",
      "Bhej diya, enjoy karo!",
      "Check karo, abhi bheja hai",
      "Inbox dekho, bhej diya 📬",
      "Requests mein dekh lo, bhej diya",
      "Done done, DMs dekho",
      "Bhej diya hai, batana kaisa laga",
    ],
  },
  question: {
    english: [
      "Great question, DM me and I'll tell you",
      "DM me, happy to help!",
      "Send me a message, I'll explain",
      "Drop me a DM for this one",
      "Message me and I'll share more",
      "DM me, easier to explain there",
      "Ask me in DMs, I'll reply!",
      "Good one! DM me",
      "Shoot me a DM about this",
      "I'll answer in DMs, message me",
      "DM me the details, I'll help",
      "Message me, will tell you everything",
      "Let's talk in DMs!",
      "DM me and I'll sort it out",
      "Happy to help, just DM me",
    ],
    hinglish: [
      "DM karo, bata dunga",
      "Message karo, sab bata deta hoon",
      "DM pe baat karte hain!",
      "Achha sawaal, DM karo",
      "Inbox mein pucho, bata dunga",
      "DM karo yaar, wahan detail mein bataunga",
      "Message bhejo, help kar dunga",
      "DM karo, samjha deta hoon",
      "Ye DM pe pucho",
      "Mujhe DM karo is baare mein",
      "DM karo, reply karunga",
      "Message karo, sab clear kar dunga",
      "Inbox mein aao, bata deta hoon",
      "DM pe pucho, pakka bataunga",
      "Message karo bhai",
    ],
  },
  other: {
    english: [
      "Thank you so much!",
      "Means a lot, thanks!",
      "Glad you liked it ❤️",
      "Thank you!",
      "So happy you enjoyed it",
      "Appreciate it!",
      "Thanks for watching!",
      "Thank you, more coming soon",
      "You're the best!",
      "Thanks a ton 🙌",
      "Thank you for the love",
      "Happy you liked it!",
      "Thanks, glad it helped",
      "Cheers!",
      "Thank you, stay tuned",
    ],
    hinglish: [
      "Thank you yaar ❤️",
      "Bohot shukriya!",
      "Thanks bhai!",
      "Achha laga sunke, thank you",
      "Thank you so much yaar",
      "Shukriya!",
      "Pyaar ke liye thank you 🙌",
      "Thanks, aur aa raha hai jaldi",
      "Bohot thanks!",
      "Dil se thank you",
      "Thank you, aise hi support karte raho",
      "Mast laga sunke, thanks!",
      "Thanks yaar, glad pasand aaya",
      "Shukriya bhai",
      "Thank you, bas aise hi saath raho",
    ],
  },
};

/** Words that must never appear in a public reply. */
export const BLOCKED_WORDS = [
  "whatsapp",
  "telegram",
  "guarantee",
  "guaranteed",
  "free money",
  "giveaway",
  "click",
  "promo",
  "discount code",
  "fuck",
  "shit",
  "bitch",
  "chutiya",
  "madarchod",
  "bhenchod",
  "gaand",
];
