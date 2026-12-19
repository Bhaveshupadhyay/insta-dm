/** What /api/* answers (src/dashboard.ts); the React app (web/) imports these types too. */
import type { ReelAnalysis } from "./analysis";
import type { AnalysisStatus, DmStatus, ReplyStatus } from "./statuses";
import type { Voice } from "./voice";

export interface ApiAccount {
  id: string;
  username: string;
  name: string | null;
  picture: string | null;
}

export interface ApiMe {
  account: ApiAccount & { connected_at: number; webhooks: boolean; token_expires_at: number | null };
  /** Other accounts of the same connection, to switch to. */
  others: ApiAccount[];
  /** You run this server: the Admin page is yours. */
  operator: boolean;
  /** Username of the server's own account, if it is part of this connection. A disconnect keeps its Reels. */
  own_username: string | null;
  /** Comments on this account are answered: every connected account's are, once its Reels are switched on. */
  live: boolean;
  /** Link DMs are switched on for this server. */
  dms_live: boolean;
  /** Nothing is really sent. */
  dry_run: boolean;
  /** Sending is stopped for this account from outside its settings: the operator's kill switch, or for the server's own account a token error. */
  server_paused: boolean;
  /** Comments waiting on the Review page. */
  review: number;
  settings: {
    /** null: not chosen yet; voice_default is what is used meanwhile. */
    voice: Voice | null;
    voice_default: Voice;
    dm_per_hour: number;
    dm_per_hour_max: number;
    /** DMs end with "Sent automatically". */
    dm_footer: boolean;
    paused_by: "creator" | "operator" | "token" | null;
  };
}

export interface ApiReel {
  id: string;
  title: string | null;
  caption: string | null;
  permalink: string | null;
  thumbnail: string | null;
  posted_at: number | null;
  status: AnalysisStatus | null;
  automation_on: boolean;
  cta: "none" | "detected" | "on" | "off";
  comments: number;
  dms: number;
  replies: number;
}

export interface ApiCta {
  source: "detected" | "edited" | "manual";
  offer: string;
  intent: string;
  example_phrases: string[];
  /** A comment that is exactly one of these gets the DM without asking the AI. */
  strict_keywords: string[];
  dm_message: string;
  dm_link: string;
  enabled: boolean;
}

export interface ApiReelDetail {
  reel: ApiReel & {
    script: string | null;
    script_source: string | null;
    reply_rate: number;
    max_thread_replies: number | null;
    faq: string;
  };
  analysis: ReelAnalysis | null;
  cta: ApiCta | null;
}

export type ActivityFilter = "all" | "dm" | "replied" | "skipped";

export interface ApiComment {
  id: string;
  username: string | null;
  text: string | null;
  at: number;
  label: string | null;
  confidence: number | null;
  dm_status: DmStatus;
  reply_status: ReplyStatus;
  reply_text: string | null;
  /** Older than 90 days: its text and author are deleted. */
  erased: boolean;
}

export interface ApiActivity {
  comments: ApiComment[];
  /** Pass as ?before= for the next page; null on the last one. */
  next: string | null;
}

/** "Check for new comments". */
export interface ApiCheck {
  /** Being answered now. */
  found: number;
  /** Instagram didn't say who wrote these, so they can't be answered. */
  no_author: number;
  /** Instagram stopped answering before the last page. */
  partial: boolean;
}

export interface ApiReviewItem {
  id: string;
  username: string | null;
  text: string | null;
  at: number;
  /** null: the AI couldn't be asked. */
  confidence: number | null;
  /** Until the DM can't be sent any more. */
  hours_left: number;
  /** The Reel's DM is on, so "Send DM" works. */
  can_send: boolean;
  reel: { id: string; title: string | null; thumbnail: string | null };
}

export interface ApiReview {
  /** Oldest first: those run out of time first. */
  comments: ApiReviewItem[];
  /** All that wait; `comments` is the first page. */
  total: number;
  /** In the answer to an approval: it is saved, but the queue is down, so the DM goes out later. */
  delayed?: boolean;
}

/** What a comment would get. Nothing is sent. */
export interface ApiTry {
  label: string;
  confidence: number | null;
  /** It is one of the exact keywords, so the AI wasn't asked. */
  exact: boolean;
  dm: { verdict: "send" | "review" | "no"; text: string | null };
  /** The comment asks for the offer, but today gets no DM: no message is saved, or DMs are off for the Reel or the server. */
  dm_off: "no_message" | "reel" | "server" | null;
  /** `why` there is none. tags: it talks to someone else. */
  reply: { text: string | null; why: "off" | "review" | "spam" | "tags" | "failed" | null };
}

export interface ApiAdmin {
  accounts: Array<
    ApiAccount & {
      own: boolean;
      connected_at: number;
      token_expires_at: number | null;
      webhooks: boolean;
      paused_by: "creator" | "operator" | "token" | null;
      dm_per_hour: number;
      reels: number;
      needs_input: number;
      failed: number;
      analyses_today: number;
    }
  >;
  stats: {
    dms_last_hour: number;
    /** In the last 24 hours, as are dm_status and reply_status (by last change). */
    dms_sent: number;
    dm_budget_left: number;
    dm_status: Record<string, number>;
    reply_status: Record<string, number>;
    dead_letters: Record<string, number>;
  };
  server_paused: string | null;
}
