-- Linkwatt v2 schema. Additive on purpose: `npm run deploy` migrates before it
-- uploads the new Worker, so the v1 Worker must keep running on this schema, and
-- a rollback must stay possible.
--
-- Kept from v1 with the same shape: settings, max_power, weather, tempo.
-- Kept but no longer used: daily, load_point, sync_state. A later migration drops
-- them once their replacement is live.

-- Load curve. Keyed on UTC, so the repeated autumn hour keeps both of its values.
CREATE TABLE interval (
  start_utc INTEGER PRIMARY KEY, -- Unix seconds
  minutes INTEGER NOT NULL CHECK (minutes BETWEEN 1 AND 60 AND 60 % minutes = 0),
  wh REAL NOT NULL CHECK (wh >= 0),
  CHECK (start_utc % (minutes * 60) = 0)
);

-- One row per Paris calendar day. Month and year views read this table only.
CREATE TABLE day (
  date TEXT PRIMARY KEY CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  official_wh REAL CHECK (official_wh >= 0), -- daily total published by Enedis
  curve_wh REAL CHECK (curve_wh >= 0),       -- sum of this day's intervals
  total_wh REAL GENERATED ALWAYS AS (COALESCE(official_wh, curve_wh)) VIRTUAL,
  hp_wh REAL CHECK (hp_wh >= 0),
  hc_wh REAL CHECK (hc_wh >= 0),
  cost_eur REAL,                             -- NULL when it cannot be computed, never 0
  baseload_w REAL CHECK (baseload_w >= 0),
  covered_minutes INTEGER NOT NULL DEFAULT 0 CHECK (covered_minutes >= 0),
  expected_minutes INTEGER NOT NULL CHECK (expected_minutes IN (1380, 1440, 1500)),
  coverage REAL GENERATED ALWAYS AS (1.0 * covered_minutes / expected_minutes) VIRTUAL
);

-- A tariff applies from valid_from (Paris date) until the next version starts.
CREATE TABLE tariff (
  id INTEGER PRIMARY KEY,
  valid_from TEXT NOT NULL UNIQUE CHECK (valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  kind TEXT NOT NULL CHECK (kind IN ('base', 'hphc', 'tempo')),
  subscribed_kva REAL NOT NULL CHECK (subscribed_kva > 0),
  subscription_eur_month REAL NOT NULL CHECK (subscription_eur_month >= 0)
);

CREATE TABLE tariff_price (
  tariff_id INTEGER NOT NULL REFERENCES tariff (id) ON DELETE CASCADE,
  bucket TEXT NOT NULL CHECK (bucket IN (
    'base', 'hp', 'hc', 'blue_hp', 'blue_hc', 'white_hp', 'white_hc', 'red_hp', 'red_hc'
  )),
  eur_per_kwh REAL NOT NULL CHECK (eur_per_kwh >= 0),
  PRIMARY KEY (tariff_id, bucket)
) WITHOUT ROWID;

-- Minutes since midnight, Paris time. 22:30-06:30 is (1350, 390): an end before
-- its start wraps past midnight.
CREATE TABLE tariff_off_peak (
  tariff_id INTEGER NOT NULL REFERENCES tariff (id) ON DELETE CASCADE,
  start_minute INTEGER NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute INTEGER NOT NULL CHECK (end_minute BETWEEN 0 AND 1439),
  PRIMARY KEY (tariff_id, start_minute),
  CHECK (start_minute <> end_minute)
) WITHOUT ROWID;

-- One row per dataset, so that one failing dataset cannot stop or hide another.
CREATE TABLE sync_job (
  dataset TEXT PRIMARY KEY CHECK (dataset IN ('daily', 'load_curve', 'max_power', 'tempo', 'weather')),
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'ok', 'error')),
  source TEXT, -- where the last attempt read from
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  backfill_before TEXT, -- history is requested before this date next
  backfill_done INTEGER NOT NULL DEFAULT 0 CHECK (backfill_done IN (0, 1))
) WITHOUT ROWID;

INSERT INTO sync_job (dataset) VALUES ('daily'), ('load_curve'), ('max_power'), ('tempo'), ('weather');
