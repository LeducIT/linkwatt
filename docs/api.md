# Read API

Read-only JSON routes. An AI assistant can use the [MCP server](mcp.md) instead.

| Route                | Access                 | Returns                                     |
| -------------------- | ---------------------- | ------------------------------------------- |
| `GET /api/health`    | Public                 | `{ "ok": true, "name": "linkwatt" }`        |
| `GET /api/summary`   | Access or `read` token | A day, week, month or year                  |
| `GET /api/forecast`  | Access or `read` token | Month to date, and an estimate of the month |
| `GET /api/anomalies` | Access or `read` token | Unusual days and power warnings             |
| `GET /api/weather`   | Access or `read` token | Daily temperatures and heating degree days  |
| `GET /api/readings`  | Access or `read` token | Stored days or intervals of a range         |

The sync routes and the push endpoint are described in [sync.md](sync.md).

```sh
curl -H "Authorization: Bearer $LINKWATT_TOKEN" \
  'https://linkwatt.example.com/api/summary?period=month&date=2026-05-10'
```

[mcp.md](mcp.md#connect-a-client) shows how to create a `read` token. Behind Cloudflare Access, a script also needs an Access service token to reach `/api/*`: see "Letting Bearer clients through Access" in the [README](../README.md).

## Conventions

- Dates are Paris calendar days, `YYYY-MM-DD`. `endExclusive` is the day after the last one.
- Energy is in Wh, power in W or VA, subscribed power in kVA, amounts in EUR. Numbers have at most 4 decimals, except in `/api/readings`.
- `null` means unknown, never 0.
- Answers carry `Cache-Control: no-store`.

| Status | Body                 | Meaning                                                        |
| ------ | -------------------- | -------------------------------------------------------------- |
| `400`  | `{ "error": "..." }` | Invalid or unknown parameter                                   |
| `401`  | `{ "error": "..." }` | No Access session and no token, or an unknown or revoked token |
| `403`  | `{ "error": "..." }` | Token without the `read` scope                                 |

Error messages are in French.

## `GET /api/summary`

| Parameter | Type                             | Default | Description                                         |
| --------- | -------------------------------- | ------- | --------------------------------------------------- |
| `period`  | `day`, `week`, `month` or `year` | `month` | Calendar period. Weeks follow ISO 8601, from Monday |
| `date`    | date, from 2000-01-01 to today   | today   | Any date in the period                              |

| Field          | Type           | Description                                                                                  |
| -------------- | -------------- | -------------------------------------------------------------------------------------------- |
| `period`       | string         | As requested                                                                                 |
| `label`        | string         | `2026-05-10`, `2026-W19`, `2026-05` or `2026`                                                |
| `start`        | date           | First day                                                                                    |
| `endExclusive` | date           | Day after the last one                                                                       |
| `inProgress`   | boolean        | The period is not over                                                                       |
| `totalWh`      | number or null | Energy of the known days                                                                     |
| `avgDailyWh`   | number or null | Average of the days whose energy is entirely known                                           |
| `buckets`      | object         | `{ "wh", "eur" }` by price band                                                              |
| `cost`         | Cost           | See below                                                                                    |
| `completeness` | Completeness   | See below                                                                                    |
| `baseloadW`    | number or null | Median power of the nights                                                                   |
| `maxPower`     | Power or null  | Highest power of the period                                                                  |
| `comparison`   | Comparison     | The period before, cut after as many days when this one is in progress                       |
| `series`       | array          | Same fields from `label` to `maxPower`, without `inProgress`, by day, or by month for a year |
| `intervals`    | array          | Only for `period=day`. See below                                                             |

The price bands are `base`, `hp` and `hc`, or `blue_hp`, `blue_hc`, `white_hp`, `white_hc`, `red_hp` and `red_hc`. `hp` is peak and `hc` is off-peak. Only the bands in use are present.

**Cost**

| Field             | Type           | Description                                                      |
| ----------------- | -------------- | ---------------------------------------------------------------- |
| `energyEur`       | number or null | Null as soon as some known energy has no price                   |
| `subscriptionEur` | number or null | Subscription, spread over the days of each month                 |
| `totalEur`        | number or null | Sum of both                                                      |
| `lowerBound`      | boolean        | Days are partial or missing: the real energy and cost are higher |
| `pricedEnergyEur` | number         | Cost of the energy that has a price                              |
| `unpricedWh`      | number         | Energy that has none                                             |

**Completeness**

| Field            | Type    | Description                                                 |
| ---------------- | ------- | ----------------------------------------------------------- |
| `complete`       | boolean | The period is over, with all its energy and prices          |
| `splitEstimated` | boolean | The split between bands is an estimate for some days        |
| `elapsedDays`    | integer | Days that can be judged. Today only counts once it has data |
| `measuredDays`   | integer | Days whose energy and split are known                       |
| `estimatedDays`  | integer | Days whose energy is known and whose split is an estimate   |
| `partialDays`    | integer | Days whose energy is a lower bound                          |
| `missingDays`    | integer | Days without data                                           |

**Power**

| Field           | Type           | Description                                             |
| --------------- | -------------- | ------------------------------------------------------- |
| `date`          | date           | Day of the peak                                         |
| `va`            | number         | Power in VA                                             |
| `at`            | string         | Paris time, `YYYY-MM-DD HH:MM:SS`                       |
| `subscribedKva` | number or null | Subscribed power on that day                            |
| `ratio`         | number or null | Peak over subscribed power. Above 1, the meter may trip |

**Comparison**

| Field        | Type           | Description                                                                         |
| ------------ | -------------- | ----------------------------------------------------------------------------------- |
| `previous`   | object         | `start`, `endExclusive`, `totalWh`, `avgDailyWh`, `buckets`, `cost`, `completeness` |
| `comparable` | boolean        | Neither period has partial or missing days                                          |
| `deltaWh`    | number or null | Difference in energy. Null when the periods are not comparable                      |
| `deltaEur`   | number or null | Difference in total cost. Null when the periods are not comparable                  |
| `dailyRatio` | number or null | Change in average daily energy: 0.25 is 25 % more                                   |

**Intervals**

| Field       | Type           | Description                                       |
| ----------- | -------------- | ------------------------------------------------- |
| `startUtc`  | integer        | Start, in Unix seconds                            |
| `minutes`   | integer        | Length                                            |
| `wh`        | number         | Energy as measured, not scaled to the daily total |
| `offPeakWh` | number or null | Off-peak part. Null without off-peak hours        |
| `eur`       | number or null | Cost. Null without a price                        |

## `GET /api/readings`

Every parameter is required. Returns an array, oldest first, with only the days or intervals that have data. Numbers are not rounded.

| Parameter    | Type                           | Description                                                               |
| ------------ | ------------------------------ | ------------------------------------------------------------------------- |
| `kind`       | `days` or `intervals`          | Daily totals, or the load curve                                           |
| `from`, `to` | date, from 2000-01-01 to today | First and last day, both included. At most 366 days, or 7 for `intervals` |

| `kind`      | Field      | Type           | Description                              |
| ----------- | ---------- | -------------- | ---------------------------------------- |
| `days`      | `date`     | date           | Paris date                               |
| `days`      | `wh`       | number or null | Energy of the day                        |
| `days`      | `whole`    | 0 or 1         | 1 when `wh` is all the energy of the day |
| `days`      | `tmean`    | number or null | Mean temperature in °C                   |
| `intervals` | `startUtc` | integer        | Start, in Unix seconds                   |
| `intervals` | `minutes`  | integer        | Length                                   |
| `intervals` | `wh`       | number         | Energy as measured                       |

## `GET /api/forecast`

No parameter.

| Field        | Type           | Description                                                          |
| ------------ | -------------- | -------------------------------------------------------------------- |
| `month`      | string         | `YYYY-MM`                                                            |
| `today`      | date           | Paris date of the request                                            |
| `estimate`   | `true`         | The projection is an estimate, never a bill                          |
| `toDate`     | object         | `totalWh`, `cost` and `completeness` since the start of the month    |
| `projection` | object or null | The whole month. Null with fewer than 7 known days among the last 28 |

`projection` holds `totalWh`, `energyEur`, `subscriptionEur`, `totalEur`, `projectedDays` (days that were estimated) and `basedOnDays` (known days it rests on). The three amounts can be null.

## `GET /api/anomalies`

| Parameter | Type                           | Default | Description                                |
| --------- | ------------------------------ | ------- | ------------------------------------------ |
| `date`    | date, from 2000-01-01 to today | today   | Last day                                   |
| `days`    | integer, 1 to 92               | 30      | Number of days, up to and including `date` |

| Field                   | Type  | Description                                                                          |
| ----------------------- | ----- | ------------------------------------------------------------------------------------ |
| `start`, `endExclusive` | date  | Days that were looked at                                                             |
| `energy`                | array | `date`, `wh`, `baselineWh` (median of the 28 days before), `score`, `direction`      |
| `power`                 | array | Power fields, and `level`: `near` from 90 % of the subscribed power, `over` above it |

`score` is the distance to `baselineWh` in robust standard deviations. `direction` is `high` or `low`.

## `GET /api/weather`

Same parameters as `/api/anomalies`. Returns `{ "days": [...] }`, with only the days that have data:

| Field                   | Type           | Description                                |
| ----------------------- | -------------- | ------------------------------------------ |
| `date`                  | date           | Paris date                                 |
| `tmean`, `tmin`, `tmax` | number or null | Mean, lowest and highest temperature in °C |
| `hdd`                   | number or null | Heating degree days, base 18 °C            |

The data comes from [Open-Meteo](https://open-meteo.com/) under CC BY 4.0: credit it where you show it.
