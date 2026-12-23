CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE daily (
  date TEXT PRIMARY KEY,
  wh INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE load_point (
  ts TEXT PRIMARY KEY,
  watts INTEGER NOT NULL,
  step TEXT NOT NULL,
  nature TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE max_power (
  date TEXT PRIMARY KEY,
  va INTEGER NOT NULL,
  measured_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE weather (
  date TEXT PRIMARY KEY,
  tmean REAL,
  tmin REAL,
  tmax REAL
);

CREATE TABLE tempo (
  date TEXT PRIMARY KEY,
  color TEXT NOT NULL
);

CREATE TABLE sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_sync_at TEXT,
  last_status TEXT,
  last_detail TEXT,
  backfill_daily_before TEXT,
  backfill_curve_before TEXT
);

INSERT INTO sync_state (id, last_status) VALUES (1, 'never');

CREATE INDEX idx_load_point_ts ON load_point (ts);
