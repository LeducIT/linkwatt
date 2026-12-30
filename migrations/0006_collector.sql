-- External collector: it shares the call budget and the ban back-off of the Worker.
-- Additive: earlier Workers ignore all of it, and keep counting their calls in api_budget.

-- Who received the ban in force. NULL, which earlier Workers leave, means the Worker.
ALTER TABLE sync_job ADD COLUMN blocked_by TEXT CHECK (blocked_by IN ('worker', 'collector'));
-- Days from this date on are gaps to catch up. Earlier ones are history to backfill.
ALTER TABLE sync_job ADD COLUMN collector_since TEXT;

-- Kept apart from `attempts`, so that days given up by the Worker are tried again.
ALTER TABLE sync_job_day ADD COLUMN collector_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (collector_attempts >= 0);
-- Paris date from which the day may be asked for again.
ALTER TABLE sync_job_day ADD COLUMN collector_next_on TEXT;

-- One row per Conso API call, written in the transaction that counts it in api_budget. While
-- `result` is NULL the call may be in progress: no other call is granted before `expires_at`.
CREATE TABLE conso_call (
  id TEXT PRIMARY KEY,
  caller TEXT NOT NULL CHECK (caller IN ('worker', 'collector')),
  lane TEXT CHECK (lane IN ('recent', 'gap', 'backfill', 'retry')),
  dataset TEXT NOT NULL CHECK (dataset IN ('daily', 'load_curve', 'max_power')),
  start TEXT NOT NULL,
  end_exclusive TEXT NOT NULL CHECK (end_exclusive > start),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'), -- Paris date
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  closed_at TEXT,
  result TEXT CHECK (result IN (
    'ok', 'no_data', 'out_of_history', 'unauthorized', 'blocked', 'error', 'push_failed'
  )),
  http_status INTEGER
);

CREATE INDEX idx_conso_call_date ON conso_call (date);
CREATE INDEX idx_conso_call_open ON conso_call (expires_at) WHERE result IS NULL;

-- Ranges that Enedis explicitly refused. Data that arrives another way still counts as present.
CREATE TABLE conso_unavailable (
  dataset TEXT NOT NULL CHECK (dataset IN ('daily', 'load_curve', 'max_power')),
  reason TEXT NOT NULL CHECK (reason IN ('no_data', 'out_of_history')),
  start TEXT NOT NULL,
  end_exclusive TEXT NOT NULL CHECK (end_exclusive > start),
  recheck_on TEXT, -- Paris date of one last check. NULL: never asked for again
  PRIMARY KEY (dataset, reason, start)
) WITHOUT ROWID;
