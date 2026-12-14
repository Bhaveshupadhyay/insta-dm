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

export const PERSONA = `You reply to comments on your own Instagram Reels as the creator. You are a man.
Tone: warm, casual, a little playful, like talking to a friend. Never salesy.
In Hindi/Hinglish always use male first-person forms ("bataunga", "karta hoon", "bhej dunga"), never female ones ("batati hoon", "karungi").
Address people with "yaar" or "dost", or no name at all. Say "bhai" only if they said it first: many commenters are women.`;

/** Extra rules for every reply, added to the system prompt. */
export const REPLY_RULES = [
  "If they ask when the next part (Part 2, agla part…) is coming, say you're working on it and it will be released soon. Never give a date.",
  "If they say the story is fake, wrong, copied or not real, calmly say it's taken from a real story and it has a lesson in it. Don't argue or mock them.",
];

/**
 * Female first-person verb forms. You write as a man, so a reply with one of
 * these is rejected and a template is used instead.
 */
export const OFF_VOICE_RE =
  /\b\w+(ungi|oongi)\b|\b\w+ti\s+(hoon|hu|hun|hoo)\b|\b(rahi|gayi|gai|chuki)\s+(hoon|hu|hun)\b/i;

/**
 * Asks when the next part comes ("Part 2 kab aayega?", "Part 2 please", or
 * just "Part 2"), not a mention of one ("Part 1 was great!").
 */
const PART = String.raw`(\bpart\s*-?\s*(\d+|two|do)\b|पार्ट\s*\d*|भाग\s*\d+)`;
const ASK = String.raw`(kab|when|aa?y[eia]|chahiye|chaiye|please|plz|pls|upload|lao|jaldi|soon|bhi|\?|कब|आए|जल्दी|चाहिए|लाओ)`;
export const NEXT_PART_RE = new RegExp(
  [
    String.raw`\b(next|agla|agle|agli|dusra|doosra)\s*(part|episode|ep|bhag|bhaag)\b|अगला\s*भाग`,
    String.raw`${PART}[^.!]{0,30}${ASK}`,
    String.raw`\b(kab|when|please|plz|pls|upload)\b[^.!?]{0,20}${PART}`,
    String.raw`^\W*${PART}\W*$`,
  ].join("|"),
  "i",
);

/**
 * Says the story is fake, wrong or copied: the word has to be about the story
 * ("Galt story h", "this is fake", "sab jhooth hai", or just "Fake"), so
 * "fake friends", "galat kiya usne" or "what is wrong with trains?" don't count.
 */
const CHALLENGE = String.raw`(fake|galat|galt|glt|jhoot|jhooth|jhuth|jhoothi|copy|copied|wrong|bakwas|bakwaas|false|scripted)`;
export const STORY_CHALLENGE_RE = new RegExp(
  [
    String.raw`\b(story|kahani|kahaani|video|reel|this|ye|yeh|ya|its|it's|sab|bilkul|totally)\W+(\w+\W+){0,2}${CHALLENGE}\b`,
    String.raw`\b${CHALLENGE}\W+(story|kahani|kahaani|video|reel|hai|he|h|hain|bro|bhai|yaar)\b`,
    String.raw`^\W*${CHALLENGE}\W*$`,
    String.raw`real\s*nahi|sach\s*nahi|झूठ|गलत|फेक`,
  ].join("|"),
  "i",
);

/** Fallbacks for those two cases, used instead of the kind's templates. */
/**
 * The comment's mood, for picking a stock reply when Gemma can't write one.
 * Sad is checked before praise, so "💔❤️" gets the warm reply.
 */
export const SAD_RE =
  /[😢😭💔🥀😓😞🥺😔☹😿😥😪]|\b(sad|crying|cried|emotional|dukh|dukhi|udaas|rula\s*(diya|di|dete?)|ro\s*(diya|di|pada|padi|gaya|gayi)|rona\s*aa)\b|रुला|रो\s*(दिया|पड़ा)|दुख/iu;
export const LAUGH_RE = /[😂🤣😆😹]|\b(haha+|hehe+|lol|lmao)\b/iu;
export const PRAISE_RE =
  /[❤♥💖💗💓💞💕🧡💛💚💙💜🤍😍🥰😘🤩🔥👏🙌💯✨👍👌🙏😊☺💐🌹]|\b(nice|best|great|amazing|awesome|osm|superb|love|loved|lovely|beautiful|wow|wah+|waah+|mast|badhiya|bdhiya|accha|achha|acha|kamaal|kamal|zabardast|jabardast|shandar|shaandaar|heart\s*touching|goosebumps|thanks?|thank\s*you|shukriya|sahi|perfect|brilliant|excellent|outstanding|fantastic|bawal|op)\b/iu;

/** Which stock replies fit this comment; null = none fits, so post nothing. */
export type Mood = "sad" | "laugh" | "praise" | null;
/**
 * 🥹 is held-back tears: sad ("koi nhi hai 🥹") or moved ("so happy for you 🥹❤️").
 * It counts as sad only when nothing in the comment says laugh or praise.
 */
const MOVED_RE = /🥹/u;

export function commentMood(comment: string): Mood {
  if (SAD_RE.test(comment)) return "sad";
  if (LAUGH_RE.test(comment)) return "laugh";
  if (PRAISE_RE.test(comment)) return "praise";
  if (MOVED_RE.test(comment)) return "sad";
  return null;
}

export const SPECIAL_TEMPLATES: Record<"next_part" | "story_challenge" | "sad" | "laugh", Record<Lang, string[]>> = {
  next_part: {
    english: [
      "Working on it, coming soon!",
      "It's in the works, out soon",
      "Making it right now, stay tuned",
      "Coming soon, I'm working on it",
      "Almost there, releasing soon!",
      "On it! Next part is coming soon",
    ],
    hinglish: [
      "Kaam chal raha hai, jaldi aayega!",
      "Bana raha hoon, bas jaldi aa raha hai",
      "Uspe kaam chal raha hai, jaldi release karunga",
      "Jaldi aayega, stay tuned",
      "Bas thoda wait, jaldi laaunga",
      "Ban raha hai, jaldi milega!",
    ],
  },
  story_challenge: {
    english: [
      "It's taken from a real story, and it has a lesson in it",
      "Based on a real story, the lesson is what matters",
      "This one comes from a real story, with a lesson in it",
      "It's from a real story, the lesson is the point",
    ],
    hinglish: [
      "Ye ek real story se liya hai, aur isme ek seekh hai",
      "Real story pe based hai, seekh pe dhyan do",
      "Sachi kahani se li hai, aur isme ek lesson hai",
      "Ye real story hai bhai, aur isme ek seekh chhupi hai",
    ],
  },
  // A sad or emotional comment: warm, never "glad you enjoyed it".
  sad: {
    english: [
      "I know, this one hits hard ❤️",
      "Felt the same while making it 💔",
      "Some stories stay with you ❤️",
      "It touched me too, thank you for feeling it",
    ],
    hinglish: [
      "Haan yaar, ye kahani dil ko chhoo jaati hai ❤️",
      "Banate waqt main bhi emotional ho gaya tha 💔",
      "Kuch kahaniyan dil mein reh jaati hain ❤️",
      "Samajh sakta hoon yaar, dil bhaari ho jaata hai 💔",
    ],
  },
  laugh: {
    english: ["Haha 😂", "😂😂 love this", "Haha, that's a good one 😂", "Haha true 😂"],
    hinglish: ["Haha 😂", "😂😂 sahi hai", "Haha, ekdum sahi 😂", "Ye bhi sahi hai yaar 😂"],
  },
};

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
