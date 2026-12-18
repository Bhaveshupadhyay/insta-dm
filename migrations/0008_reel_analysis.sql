-- Reel analysis v2 (docs/PRODUCT_PLAN.md, 5.1 and 5.2): what Instagram says
-- about the Reel, what the AI understood, and where the analysis stands.
ALTER TABLE reels ADD COLUMN permalink TEXT;
ALTER TABLE reels ADD COLUMN caption TEXT;
ALTER TABLE reels ADD COLUMN thumbnail_url TEXT;
ALTER TABLE reels ADD COLUMN posted_at INTEGER;
ALTER TABLE reels ADD COLUMN analysis_status TEXT;             -- queued | fetching | analyzing | ready | needs_input | failed; NULL = never asked for
ALTER TABLE reels ADD COLUMN analysis TEXT;                    -- JSON, ReelAnalysis in src/analysis.ts
ALTER TABLE reels ADD COLUMN analysis_error TEXT;
ALTER TABLE reels ADD COLUMN analysis_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reels ADD COLUMN analysis_next_at INTEGER;         -- when a queued Reel is due
ALTER TABLE reels ADD COLUMN analysis_updated_at INTEGER;
ALTER TABLE reels ADD COLUMN analysis_claim TEXT;              -- the run that owns the row
ALTER TABLE reels ADD COLUMN analysis_upload TEXT;             -- JSON, the creator's own video at Gemini (48 h)
CREATE INDEX idx_reels_analysis ON reels(analysis_status, analysis_updated_at);

-- The call to action of a Reel, one per Reel. `detected` rows are the AI's
-- draft: off, and without a DM text, until the creator adds one and saves it.
CREATE TABLE ctas (
  media_id        TEXT PRIMARY KEY,
  source          TEXT NOT NULL,              -- detected | edited | manual
  offer           TEXT,
  intent          TEXT,
  example_phrases TEXT NOT NULL DEFAULT '[]', -- JSON array; context for the model, never a filter
  strict_keywords TEXT NOT NULL DEFAULT '[]', -- JSON array
  dm_message      TEXT,                       -- the creator's words; never AI-written
  dm_link         TEXT,
  enabled         INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);
