-- Supplier billing plan: what is paid in advance during a billing period, before the true-up.
-- Private financial data: only read and written behind Cloudflare Access, except for the write-only
-- `billing` token below. Additive: earlier Workers ignore all of it.

CREATE TABLE billing_plan (
  id INTEGER PRIMARY KEY CHECK (id = 1), -- one active plan
  supplier TEXT CHECK (length(supplier) BETWEEN 1 AND 80),
  -- The period runs from period_start, included, to true_up_date, NOT included.
  period_start TEXT NOT NULL CHECK (period_start GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  true_up_date TEXT NOT NULL CHECK (true_up_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  estimated_kwh REAL NOT NULL CHECK (estimated_kwh > 0), -- supplier's estimate for the whole period
  -- Warn when the amount left to pay exceeds this many monthly instalments.
  warning_multiple REAL NOT NULL DEFAULT 2 CHECK (warning_multiple > 0),
  -- Earlier usage no longer stands for the home. NULL: detected automatically.
  usage_since TEXT CHECK (usage_since GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  CHECK (true_up_date > period_start)
);

CREATE TABLE billing_instalment (
  plan_id INTEGER NOT NULL REFERENCES billing_plan (id) ON DELETE CASCADE,
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  amount_eur REAL NOT NULL CHECK (amount_eur > 0),
  paid INTEGER CHECK (paid IN (0, 1)), -- NULL: not recorded, assumed to be paid once past
  PRIMARY KEY (plan_id, date)
) WITHOUT ROWID;

-- 1 for a token of the `billing` scope, which can only replace the plan. The CHECK on `scope` cannot
-- be extended without rebuilding the table, so these tokens are stored with the scope `push`.
-- Only a rollback to an earlier Worker, which ignores this column, would read them as such.
ALTER TABLE api_token ADD COLUMN billing INTEGER NOT NULL DEFAULT 0 CHECK (billing IN (0, 1));
