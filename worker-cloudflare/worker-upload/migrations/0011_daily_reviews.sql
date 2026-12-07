-- Daily review receipt summaries generated once per user per Beijing day.
CREATE TABLE daily_reviews (
  review_id TEXT PRIMARY KEY CHECK (length(trim(review_id)) > 0),
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
  review_date TEXT NOT NULL CHECK (length(review_date) = 10),
  receipt_no TEXT NOT NULL CHECK (length(trim(receipt_no)) > 0),
  headline TEXT NOT NULL CHECK (length(trim(headline)) > 0),
  mood_emoji TEXT NOT NULL DEFAULT '✨' CHECK (length(trim(mood_emoji)) > 0),
  display_time TEXT NOT NULL DEFAULT '23:59' CHECK (length(trim(display_time)) > 0),
  motifs_json TEXT NOT NULL,
  items_json TEXT NOT NULL,
  closing_note TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL CHECK (length(trim(model)) > 0),
  source_stats_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (owner_id, review_date),
  FOREIGN KEY (owner_id) REFERENCES users(user_id)
);

CREATE INDEX idx_daily_reviews_owner_date
  ON daily_reviews(owner_id, review_date DESC);
