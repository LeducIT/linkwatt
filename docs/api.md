# Read API

Read-only JSON routes. An AI assistant can use the [MCP server](mcp.md) instead.

| Route                   | Access                 | Returns                                                 |
| ----------------------- | ---------------------- | ------------------------------------------------------- |
| `GET /api/health`       | Public                 | `{ "ok": true, "name": "linkwatt" }`                    |
| `GET /api/summary`      | Access or `read` token | A day, week, month or year                              |
| `GET /api/forecast`     | Access or `read` token | Month to date, and an estimate of the month             |
| `GET /api/anomalies`    | Access or `read` token | Unusual days and power warnings                         |
| `GET /api/weather`      | Access or `read` token | Daily temperatures and heating degree days              |
| `GET /api/readings`     | Access or `read` token | Stored days or intervals of a range                     |
| `GET /api/availability` | Access or `read` token | What is stored around a period, and why the rest is not |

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

| Field            | Type           | Description                                                                                      |
| ---------------- | -------------- | ------------------------------------------------------------------------------------------------ |
| `period`         | string         | As requested                                                                                     |
| `label`          | string         | `2026-05-10`, `2026-W19`, `2026-05` or `2026`                                                    |
| `start`          | date           | First day                                                                                        |
| `endExclusive`   | date           | Day after the last one                                                                           |
| `inProgress`     | boolean        | The period is not over                                                                           |
| `totalWh`        | number or null | Energy of the known days                                                                         |
| `avgDailyWh`     | number or null | Average of the days whose energy is entirely known                                               |
| `buckets`        | object         | `{ "wh", "eur" }` by price band                                                                  |
| `cost`           | Cost           | See below                                                                                        |
| `completeness`   | Completeness   | See below                                                                                        |
| `baseloadW`      | number or null | Median power of the nights                                                                       |
| `baseloadNights` | integer        | Nights it rests on: they need detailed readings between 01:00 and 05:00                          |
| `maxPower`       | Power or null  | Highest power of the period                                                                      |
| `maxPowerDays`   | integer        | Days it rests on                                                                                 |
| `comparison`     | Comparison     | The period before, cut after as many days when this one is in progress                           |
| `series`         | array          | Same fields from `label` to `maxPowerDays`, without `inProgress`, by day, or by month for a year |
| `intervals`      | array          | Only for `period=day`. See below                                                                 |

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

| Field                                | Type    | Description                                                                   |
| ------------------------------------ | ------- | ----------------------------------------------------------------------------- |
| `complete`                           | boolean | The period is over, with all its energy and prices                            |
| `splitEstimated`                     | boolean | The split between bands is an estimate for some days                          |
| `elapsedDays`                        | integer | Days that can be judged. Today only counts once it has data                   |
| `measuredDays`                       | integer | Days whose energy and split are known                                         |
| `estimatedDays`                      | integer | Days whose energy is known and whose split is an estimate                     |
| `partialDays`                        | integer | Days whose energy is a lower bound                                            |
| `missingDays`                        | integer | Days without data                                                             |
| `splitEstimatedDays`                 | integer | Days whose split is an estimate, partial days included                        |
| `detailedDays`, `partlyDetailedDays` | integer | Days whose load curve covers all of the day, or only a part of it             |
| `dailyOnlyDays`                      | integer | Days whose energy is known without any load curve                             |
| `staleDays`                          | integer | Days with new readings that are not summed up yet                             |
| `noTariffDays`                       | integer | Days without a tariff, with or without energy                                 |
| `noColorDays`, `noPriceDays`         | integer | Days with energy but without their Tempo colour, or without one of the prices |

**Power**

| Field           | Type           | Description                                             |
| --------------- | -------------- | ------------------------------------------------------- |
| `date`          | date           | Day of the peak                                         |
| `va`            | number         | Power in VA                                             |
| `at`            | string         | Paris time, `YYYY-MM-DD HH:MM:SS`                       |
| `subscribedKva` | number or null | Subscribed power on that day                            |
| `ratio`         | number or null | Peak over subscribed power. Above 1, the meter may trip |

**Comparison**

| Field         | Type           | Description                                                                            |
| ------------- | -------------- | -------------------------------------------------------------------------------------- |
| `previous`    | object         | `start`, `endExclusive`, `totalWh`, `avgDailyWh`, `buckets`, `cost`, `completeness`    |
| `comparable`  | boolean        | Neither period has partial or missing days                                             |
| `deltaWh`     | number or null | Difference in energy. Null when the periods are not comparable                         |
| `deltaEur`    | number or null | Difference in total cost. Null when the periods are not comparable                     |
| `dailyRatio`  | number or null | Change in average daily energy: 0.25 is 25 % more                                      |
| `likeForLike` | object         | `energy` and `cost`: a fair comparison when `deltaWh` or `deltaEur` is null, else null |

`likeForLike` only uses the days that are complete in both periods, each paired with the one at the same place: same weekday, same day of the month or same date of the year. It holds `days`, the daily averages `current` and `previous`, and `estimated` when a cost rests on an estimated split. It is null with fewer than 3 such days for a week, 7 for a month and 28 for a year.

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
| `recentDays` | integer        | Known days among the last 28                                         |
| `projection` | object or null | The whole month. Null with fewer than 7 known days among the last 28 |

`projection` holds `totalWh`, `energyEur`, `subscriptionEur`, `totalEur`, `projectedDays` (days that were estimated), `basedOnDays` (known days it rests on) and `splitEstimated` (some of the split between bands is an estimate). The three amounts can be null.

## `GET /api/anomalies`

| Parameter | Type                           | Default | Description                                |
| --------- | ------------------------------ | ------- | ------------------------------------------ |
| `date`    | date, from 2000-01-01 to today | today   | Last day                                   |
| `days`    | integer, 1 to 92               | 30      | Number of days, up to and including `date` |

| Field                   | Type   | Description                                                                           |
| ----------------------- | ------ | ------------------------------------------------------------------------------------- |
| `start`, `endExclusive` | date   | Days that were looked at                                                              |
| `energy`                | array  | `date`, `wh`, `baselineWh` (median of the 28 days before), `score`, `direction`       |
| `power`                 | array  | Power fields, and `level`: `near` from 90 % of the subscribed power, `over` above it  |
| `checkedDays`           | object | `energy` and `power`: days that could be judged. No alert on the others means nothing |

`score` is the distance to `baselineWh` in robust standard deviations. `direction` is `high` or `low`.

## `GET /api/availability`

Same parameters as `/api/summary`. It tells what the instance holds around a period and why days are missing. It is read-only: it calls no other service and does not count as a visit of the collector.

| Field                             | Type         | Description                                                                                              |
| --------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------- |
| `period`, `start`, `endExclusive` |              | As in `/api/summary`                                                                                     |
| `first`, `last`                   | date or null | First and last day that hold anything. Null on an empty instance                                         |
| `stored`                          | object       | `energy`, `loadCurve`, `maxPower` and `weather`: `first` and `last` stored day, and `days` in the period |
| `previous`, `next`                | date or null | Nearest days with energy or a highest power before and after the period                                  |
| `wider`                           | array        | When the period has no energy, the longer periods around it that have some: `period`, `date`, `days`     |
| `tariffFrom`                      | date or null | Start of the first tariff                                                                                |
| `collection`                      | object       | See below                                                                                                |

`collection.status` is `active`, `paused` (its budget is 0), `blocked` (Conso API refused a call), `silent` (the collector has not come for more than two days) or `off` (nothing fetches data, as when it is all imported). `collection.failing` is true when the last call failed. `collection.missing` counts the days of the period up to yesterday that lack `energy`, a whole `loadCurve` or `maxPower`:

| Count              | Meaning                                                                     |
| ------------------ | --------------------------------------------------------------------------- |
| `recent`           | Less than 8 days old: Enedis may still publish it                           |
| `pending`          | Not asked for yet                                                           |
| `retrying`         | Asked for, still missing or incomplete, and will be asked for again         |
| `stopped`          | Would be fetched if the collection were not paused, blocked or silent       |
| `tooOld`, `noData` | Enedis answered that it no longer keeps the day, or has nothing for it      |
| `unknown`          | None of the above: a disabled dataset, a day out of reach, or no collection |

Stored data always wins, wherever it came from: a day that was imported later is never listed.

## `GET /api/weather`

Same parameters as `/api/anomalies`. Returns `{ "days": [...] }`, with only the days that have data:

| Field                   | Type           | Description                                |
| ----------------------- | -------------- | ------------------------------------------ |
| `date`                  | date           | Paris date                                 |
| `tmean`, `tmin`, `tmax` | number or null | Mean, lowest and highest temperature in °C |
| `hdd`                   | number or null | Heating degree days, base 18 °C            |

The data comes from [Open-Meteo](https://open-meteo.com/) under CC BY 4.0: credit it where you show it.
