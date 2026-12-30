-- Daily sync: call budgets, ban back-off and per-day status. Additive: earlier Workers ignore it.

-- Conso API kill switch. A ban concerns the caller, not a dataset, so the three meter
-- datasets always hold the same values. No call leaves the Worker before blocked_until.
ALTER TABLE sync_job ADD COLUMN blocked_until TEXT;
ALTER TABLE sync_job ADD COLUMN blocked_reason TEXT;
ALTER TABLE sync_job ADD COLUMN block_count INTEGER NOT NULL DEFAULT 0 CHECK (block_count >= 0);

-- Detail of sync_job per Paris day: the outcome of the last attempt to fetch it. Whether a
-- day is still missing is read from the data itself, which a file or a push can complete.
CREATE TABLE sync_job_day (
  dataset TEXT NOT NULL REFERENCES sync_job (dataset),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'missing', 'error')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_attempt_at TEXT NOT NULL,
  last_error TEXT,
  PRIMARY KEY (dataset, date)
) WITHOUT ROWID;

-- Outgoing calls per service and Paris day, counted before each request. The CHECK is the
-- last line of defence: no code path can count a fourth Conso API call on the same day.
CREATE TABLE api_budget (
  service TEXT NOT NULL CHECK (service IN ('conso', 'open_meteo', 'tempo')),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 3),
  PRIMARY KEY (service, date)
) WITHOUT ROWID;
