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
  settings: {
    /** null: not chosen yet; voice_default is what is used meanwhile. */
    voice: Voice | null;
    voice_default: Voice;
    dm_per_hour: number;
    dm_per_hour_max: number;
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
}

export interface ApiActivity {
  comments: ApiComment[];
  /** Pass as ?before= for the next page; null on the last one. */
  next: string | null;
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
