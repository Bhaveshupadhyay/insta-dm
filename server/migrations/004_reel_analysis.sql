-- migrations/0008_reel_analysis.sql on Postgres.
-- Reel analysis v2 (docs/PRODUCT_PLAN.md, 5.1 and 5.2): what Instagram says
-- about the Reel, what the AI understood, and where the analysis stands.
ALTER TABLE reels ADD COLUMN permalink text;
ALTER TABLE reels ADD COLUMN caption text;
ALTER TABLE reels ADD COLUMN thumbnail_url text;
ALTER TABLE reels ADD COLUMN posted_at bigint;
ALTER TABLE reels ADD COLUMN analysis_status text;             -- queued | fetching | analyzing | ready | needs_input | failed; NULL = never asked for
ALTER TABLE reels ADD COLUMN analysis text;                    -- JSON, ReelAnalysis in src/analysis.ts
ALTER TABLE reels ADD COLUMN analysis_error text;
ALTER TABLE reels ADD COLUMN analysis_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE reels ADD COLUMN analysis_next_at bigint;         -- when a queued Reel is due
ALTER TABLE reels ADD COLUMN analysis_updated_at bigint;
ALTER TABLE reels ADD COLUMN analysis_claim text;              -- the run that owns the row
ALTER TABLE reels ADD COLUMN analysis_upload text;             -- JSON, the creator's own video at Gemini (48 h)
CREATE INDEX idx_reels_analysis ON reels(analysis_status, analysis_updated_at);

-- The call to action of a Reel, one per Reel. `detected` rows are the AI's
-- draft: off, and without a DM text, until the creator adds one and saves it.
CREATE TABLE ctas (
  media_id        text PRIMARY KEY,
  source          text NOT NULL,              -- detected | edited | manual
  offer           text,
  intent          text,
  example_phrases text NOT NULL DEFAULT '[]', -- JSON array; context for the model, never a filter
  strict_keywords text NOT NULL DEFAULT '[]', -- JSON array
  dm_message      text,                       -- the creator's words; never AI-written
  dm_link         text,
  enabled         integer NOT NULL DEFAULT 0,
  updated_at      bigint NOT NULL
);
