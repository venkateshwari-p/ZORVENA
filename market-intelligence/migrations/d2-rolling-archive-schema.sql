-- ZORVENA D2 rolling archive schema.
-- Apply to the EXISTING D2 database: zorvena-market-archive.
-- This is additive and does not delete or rewrite existing archive records.
-- The Worker copies verified rows from D1 and applies 20-day expiry on Sundays.

CREATE TABLE IF NOT EXISTS price_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  source_key TEXT NOT NULL,
  source_record_id TEXT,
  observed_on TEXT NOT NULL,
  collected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  country_code TEXT NOT NULL,
  admin1 TEXT,
  admin2 TEXT,
  locality TEXT,
  market_name TEXT,
  commodity_key TEXT NOT NULL,
  commodity_name_raw TEXT NOT NULL,
  variety TEXT,
  grade TEXT,
  price_type TEXT NOT NULL CHECK (price_type IN ('wholesale','retail','producer','international','other')),
  min_price REAL,
  max_price REAL,
  modal_price REAL,
  average_price REAL,
  currency_code TEXT NOT NULL,
  unit_name TEXT NOT NULL,
  unit_quantity REAL NOT NULL DEFAULT 1,
  source_url TEXT NOT NULL,
  quality_note TEXT,
  raw_payload TEXT,
  CHECK (min_price IS NULL OR min_price >= 0),
  CHECK (max_price IS NULL OR max_price >= 0),
  CHECK (modal_price IS NULL OR modal_price >= 0),
  CHECK (average_price IS NULL OR average_price >= 0)
);

CREATE INDEX IF NOT EXISTS idx_archive_prices_date
  ON price_observations(observed_on);

CREATE INDEX IF NOT EXISTS idx_archive_prices_commodity_date
  ON price_observations(commodity_key, observed_on);

CREATE INDEX IF NOT EXISTS idx_archive_prices_geo_date
  ON price_observations(country_code, admin1, admin2, observed_on);

CREATE INDEX IF NOT EXISTS idx_archive_prices_market_commodity
  ON price_observations(market_name, commodity_key, observed_on);

-- Read-only verification; existing rows are preserved.
SELECT COUNT(*) AS archive_records FROM price_observations;
SELECT MIN(observed_on) AS oldest_date, MAX(observed_on) AS newest_date
FROM price_observations;
