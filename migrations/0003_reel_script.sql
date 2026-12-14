-- What the Reel says (transcript or summary). Gemma uses it to answer
-- questions and react to comments. At most 4,000 characters (MAX_SCRIPT_CHARS).
ALTER TABLE reels ADD COLUMN script TEXT;
-- Where the script came from: manual (POST /admin/reels; never overwritten),
-- video (Gemini watched the Reel) or caption (only the caption so far; the
-- hourly sweep tries the video again for a day).
ALTER TABLE reels ADD COLUMN script_source TEXT;
