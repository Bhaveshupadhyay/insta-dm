/** Row states, shared with the dashboard (web/): no Worker types here. */

/** needs_input: we can't watch the video; the creator uploads it or pastes a script. */
export type AnalysisStatus = "queued" | "fetching" | "analyzing" | "ready" | "needs_input" | "failed";

/** posting: the POST to Instagram may have gone out; never posted again. */
export type ReplyStatus = "pending" | "queued" | "posting" | "sent" | "skipped" | "failed" | "dry_run";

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
