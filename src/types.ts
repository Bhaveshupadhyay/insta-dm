export interface Env {
  DB: D1Database;
  COMMENTS_Q: Queue<CommentMessage>;
  /** Access token (key "ig_token"), pause flag ("paused"), usage flag. */
  TOKENS: KVNamespace;

  // vars
  DRY_RUN: string;
  DM_PER_HOUR: string;
  IG_API_VERSION: string;

  // secrets
  IG_APP_SECRET: string;
  WEBHOOK_VERIFY_TOKEN: string;
  IG_USER_ID: string;
  /** Optional: without it, unclear comments keep their keyword label. */
  GEMINI_API_KEY?: string;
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
}

export type DmStatus =
  | "pending"
  | "sending"
  | "sent"
  | "skipped"
  | "duplicate_user"
  | "failed"
  | "expired"
  | "review"
  /** DRY_RUN: would have been sent. Counts toward the hourly budget. */
  | "dry_run";

export interface ReelRow {
  media_id: string;
  title: string | null;
  keywords: string;
  dm_template: string;
  faq: string | null;
  public_reply_rate: number;
  enabled: number;
  created_at: number;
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
