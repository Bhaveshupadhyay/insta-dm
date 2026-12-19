import type { AnalysisStatus } from "./statuses";

export type { AnalysisStatus, DmStatus, ReplyStatus } from "./statuses";

export interface Env {
  DB: D1Database;
  COMMENTS_Q: Queue<CommentMessage>;
  REPLIES_Q: Queue<ReplyMessage>;
  /** Reels to analyse (src/analyze.ts). */
  ANALYZE_Q: Queue<AnalyzeMessage>;
  /** Access token (key "ig_token"), pause flag ("paused"), usage flag. */
  TOKENS: KVNamespace;

  // vars
  DRY_RUN: string;
  /** "true" sends link DMs; anything else means public replies only. */
  DMS_ENABLED?: string;
  /** "true" likes good comments. Needs the fb_token KV key (Facebook Login, linked Page). */
  LIKES_ENABLED?: string;
  /** graph.instagram.com (Instagram Login, default) or graph.facebook.com (Unified login apps). */
  IG_GRAPH_HOST?: string;
  /** Graph API version for graph.facebook.com (comment likes), e.g. v27.0 */
  FB_API_VERSION?: string;
  /** Optional: lets the daily cron renew the Facebook Login token in fb_token. */
  FB_APP_ID?: string;
  FB_APP_SECRET?: string;
  DM_PER_HOUR: string;
  IG_API_VERSION: string;
  /** gemma-4-26b-a4b-it or gemma-4-31b-it */
  GEMMA_MODEL: string;
  /** Our Instagram username, without @: comments tagging it still get a reply. */
  IG_USERNAME?: string;
  /**
   * Comma-separated model ids tried in order when GEMMA_MODEL is overloaded
   * or times out, e.g. "gemini-3.5-flash-lite,gemini-3.1-flash-lite".
   */
  REPLY_BACKUP_MODELS?: string;
  /** Analyses new Reels (src/analysis.ts), e.g. gemini-flash-latest. */
  GEMINI_VIDEO_MODEL: string;
  /**
   * Most public replies the bot posts under one top-level comment, counting
   * its reply to the comment itself. Default 3; a Reel's max_thread_replies overrides it.
   */
  MAX_THREAD_REPLIES?: string;

  // secrets
  IG_APP_SECRET: string;
  WEBHOOK_VERIFY_TOKEN: string;
  IG_USER_ID: string;
  /** Decides every DM. Without it, comments go to `review` and nobody is DM'd. */
  GEMINI_API_KEY?: string;
  /**
   * "true": for a Reel Instagram gives no media_url for, try the downloader and
   * then Supadata (src/fallbacks.ts). Anything else is off, whatever keys are set.
   * Our own account only, never other creators' Reels (docs/PRODUCT_PLAN.md, 6.2).
   */
  REEL_FALLBACKS_ENABLED?: string;
  /** Our yt-dlp service (video-downloader repo), e.g. https://dl.example.com. Needs DOWNLOADER_TOKEN. */
  DOWNLOADER_URL?: string;
  DOWNLOADER_TOKEN?: string;
  /** Optional: Cloudflare Access service token in front of the downloader. */
  DOWNLOADER_ACCESS_ID?: string;
  DOWNLOADER_ACCESS_SECRET?: string;
  /** Transcribes a Reel from its public URL. */
  SUPADATA_API_KEY?: string;
  /** Optional: alerts and the daily summary go to this Slack incoming webhook. */
  SLACK_WEBHOOK_URL?: string;
  /** Optional: alerts and the daily summary go to this Telegram chat. */
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  /** Bearer token for /admin/*. Without it the admin API answers 503. */
  ADMIN_TOKEN?: string;
  /**
   * Optional, Worker only: copy every webhook POST here, e.g. https://<vps>/webhook,
   * to run the VPS in DRY_RUN next to the Worker (phase 1). Never set it on the VPS.
   */
  SHADOW_WEBHOOK_URL?: string;
  /**
   * Onboarding (/connect, src/onboarding.ts), Instagram API with Unified Login: the Makable DM
   * Meta app's App ID and App secret, the ID of its Facebook Login for Business configuration,
   * and the key that signs session cookies. Without all four, /connect says it isn't set up.
   */
  LOGIN_APP_ID?: string;
  LOGIN_APP_SECRET?: string;
  LOGIN_CONFIG_ID?: string;
  SESSION_SECRET?: string;
  /**
   * Encrypts connected accounts' access tokens (src/token-crypto.ts): 32 bytes in base64,
   * `openssl rand -base64 32`. /connect needs it too. Keep a copy outside the server and its backups.
   */
  TOKEN_ENC_KEY?: string;
  /** Postgres only: a DB that shows one account's rows and no others (row-level security, server/d1.ts). */
  tenantDb?: (igUserId: string) => D1Database;
  /**
   * Worker only: the address visitors use, e.g. https://insta.makable.tech. The proxy in front
   * (deploy/insta-proxy) calls us on workers.dev, and the login is built from the visitor's.
   */
  PUBLIC_ORIGIN?: string;
  /** The built dashboard, dist/web (web/, served by src/app-shell.ts). */
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

/** What the webhook puts on the comments-in queue. */
export interface CommentMessage {
  comment_id: string;
  media_id: string;
  user_id: string;
  username: string | null;
  text: string | null;
  /** When the comment was made, ms since epoch. */
  ts: number;
  /** The top-level comment this one replies to; absent for a top-level comment. */
  parent_id?: string | null;
  /** The webhook didn't know the Reel: the consumer looks it up first (src/discover.ts, ensureReel). */
  unknown_reel?: true;
  /** The connected account it belongs to; absent = the server's own. */
  account_id?: string;
}

/** What the comments consumer puts on the public-replies queue. */
export interface ReplyMessage {
  comment_id: string;
  /** "like": like the comment (src/likes.ts); unset: post the public reply. */
  action?: "like";
}

/** What discovery, the admin API and the reconciler put on the analyze-reel queue. */
export interface AnalyzeMessage {
  media_id: string;
}

export interface ReelRow {
  media_id: string;
  /** Whose Reel it is; null = the server's own account, IG_USER_ID (src/accounts.ts). */
  ig_user_id: string | null;
  title: string | null;
  keywords: string;
  dm_template: string;
  faq: string | null;
  /** What the Reel says (transcript or summary), for public replies. */
  script: string | null;
  /** manual | video | transcript (Supadata) | caption; on older Reels also caption_only */
  script_source: string | null;
  public_reply_rate: number;
  /** Most bot replies under one top-level comment; null = MAX_THREAD_REPLIES. */
  max_thread_replies?: number | null;
  enabled: number;
  created_at: number;
  permalink: string | null;
  caption: string | null;
  thumbnail_url: string | null;
  posted_at: number | null;
  /** null: never asked for (added by hand, or before reel analysis v2). */
  analysis_status: AnalysisStatus | null;
  /** JSON: ReelAnalysis (src/analysis.ts). */
  analysis: string | null;
  analysis_error: string | null;
  analysis_attempts: number;
  analysis_next_at: number | null;
  analysis_updated_at: number | null;
  analysis_claim: string | null;
  /** JSON: GeminiFile, the video the creator uploaded. */
  analysis_upload: string | null;
}

/** A Reel's call to action. `detected` is the AI's draft: off until the creator saves it. */
export interface CtaRow {
  media_id: string;
  source: "detected" | "edited" | "manual";
  offer: string | null;
  intent: string | null;
  example_phrases: string;
  strict_keywords: string;
  dm_message: string | null;
  dm_link: string | null;
  enabled: number;
  updated_at: number;
}

/** Instagram webhook payload, only the parts we read. */
export interface IgWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    changes?: Array<{
      field?: string;
      value?: {
        id?: string;
        text?: string;
        parent_id?: string;
        from?: { id?: string; username?: string };
        media?: { id?: string; media_product_type?: string };
      };
    }>;
  }>;
}

export const isDryRun = (env: Env) => env.DRY_RUN !== "false";
export const likesEnabled = (env: Env) => env.LIKES_ENABLED === "true";
/** DMs are off unless DMS_ENABLED is "true": every comment gets a public reply only. */
export const dmsEnabled = (env: Env) => env.DMS_ENABLED === "true";
