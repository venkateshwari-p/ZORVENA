-- ZORVENA Market Intelligence: additive incremental-ingestion migration
-- Target: existing D1 database "zorvena-market-db"
-- Safe: CREATE TABLE / CREATE INDEX / UPDATE only. No DROP, DELETE, TRUNCATE,
-- replacement, or modification of price_observations.
--
-- Before applying: keep the existing "zorvena-market-archive" database untouched.
-- D1 Time Travel is automatic on production-storage D1 databases (7 days on Free).
-- For an offline backup, run:
--   npx wrangler d1 export zorvena-market-db --remote --output=zorvena-market-db-before-ingestion.sql
-- Run from market-intelligence/ with Wrangler authenticated.

CREATE TABLE IF NOT EXISTS import_batches (
  batch_id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL,
  import_type TEXT NOT NULL CHECK (import_type IN ('csv','api')),
  source_file TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','success','partial','failed')),
  records_received INTEGER NOT NULL DEFAULT 0,
  records_valid INTEGER NOT NULL DEFAULT 0,
  records_inserted INTEGER NOT NULL DEFAULT 0,
  records_skipped INTEGER NOT NULL DEFAULT 0,
  validation_errors INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_import_batches_started
  ON import_batches(started_at DESC);

CREATE INDEX IF NOT EXISTS idx_import_batches_source_status
  ON import_batches(source_key, status, started_at DESC);


-- Audit daily D1 -> D2 copies and weekly D1 deletion / D2 expiry passes.
CREATE TABLE IF NOT EXISTS archive_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','success','failed')),
  d1_window_start TEXT NOT NULL,
  d2_window_start TEXT NOT NULL,
  records_copied INTEGER NOT NULL DEFAULT 0,
  records_deleted_d1 INTEGER NOT NULL DEFAULT 0,
  records_expired_d2 INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_archive_runs_started
  ON archive_runs(started_at DESC);

-- Enable the already-registered AGMARKNET source for the scheduled daily collector.
UPDATE data_sources
SET enabled = 1
WHERE source_key = 'india_agmarknet_ogd';

-- Verify the migration without changing any observations.
SELECT 'price_observations' AS table_name, COUNT(*) AS row_count
FROM price_observations
UNION ALL
SELECT 'import_batches', COUNT(*) FROM import_batches;

SELECT source_key, enabled, expected_frequency
FROM data_sources
WHERE source_key = 'india_agmarknet_ogd';
