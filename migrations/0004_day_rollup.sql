-- What a `day` row needs so that week, month and year views never read `interval`.
-- Additive: the previous Worker ignores these columns.
--
-- Rows hold energy only. Prices and Tempo colours are applied when a view is read, so
-- a corrected price or a late colour needs no rewrite. `cost_eur` therefore stays NULL.

-- Part of hc_wh used before 06:00. It is billed at the colour of the previous Tempo day.
ALTER TABLE day ADD COLUMN early_hc_wh REAL CHECK (early_hc_wh >= 0);
-- Off-peak ranges that produced hp_wh and hc_wh, such as '0-390,750-870,1350-1440'. NULL when
-- the tariff has none to apply. A row whose ranges are not the tariff's is out of date.
ALTER TABLE day ADD COLUMN off_peak TEXT;
-- Ingest increments curve_rev when it writes intervals of this day. The rollup copies
-- the value it read into rollup_rev: the row is out of date while they differ.
ALTER TABLE day ADD COLUMN curve_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE day ADD COLUMN rollup_rev INTEGER NOT NULL DEFAULT 0;
