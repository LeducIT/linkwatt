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

The [billing routes](#billing) are private and also write. The sync routes and the push endpoint are described in [sync.md](sync.md).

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

## Billing

What the supplier charges in advance, and an estimate of the true-up. The [README](../README.md#instalments-and-true-up) explains the rules. This is private financial data: `read` and `push` tokens are refused.

| Route                          | Access                    | Purpose                                    |
| ------------------------------ | ------------------------- | ------------------------------------------ |
| `GET /api/billing`             | Access                    | The plan and its forecast                  |
| `GET /api/settings/billing`    | Access                    | `{ "plan": ... }`, null without a plan     |
| `PUT /api/settings/billing`    | Access                    | Replace the whole plan                     |
| `DELETE /api/settings/billing` | Access                    | Remove the plan and its instalments        |
| `PUT /api/ingest/billing`      | Access or `billing` token | Replace the whole plan. Reads nothing back |

### The plan

```json
{
  "supplier": "Example Energy",
  "periodStart": "2030-03-01",
  "trueUpDate": "2031-03-01",
  "estimatedKwh": 4200,
  "warningMultiple": 2,
  "usageSince": null,
  "instalments": [
    { "date": "2030-03-10", "amountEur": 75.5, "paid": true },
    { "date": "2030-04-10", "amountEur": 75.5 }
  ]
}
```

| Field             | Type           | Default | Description                                                                                   |
| ----------------- | -------------- | ------- | --------------------------------------------------------------------------------------------- |
| `supplier`        | string or null | null    | At most 80 characters                                                                         |
| `periodStart`     | date           |         | First day of consumption                                                                      |
| `trueUpDate`      | date           |         | Day of the true-up, **not included** in the period. At most 400 days after `periodStart`      |
| `estimatedKwh`    | number         |         | The supplier's estimate for the whole period                                                  |
| `warningMultiple` | number         | 2       | Warn when the amount to pay exceeds this many monthly instalments, from 0.1 to 100            |
| `usageSince`      | date or null   | null    | Ignore earlier usage for the days to come. Null: detected automatically. Not in the future    |
| `instalments`     | array          |         | 1 to 60, in any order, with different dates from `periodStart` to the day before `trueUpDate` |
| `amountEur`       | number         |         | Above 0, in whole cents                                                                       |
| `paid`            | boolean, null  | null    | `true`: recorded as paid. `false`: unpaid. Null: assumed to be paid once its date has passed  |

A `PUT` replaces everything in one transaction: optional fields that are left out go back to their default, including `usageSince` and the `paid` flags set in the settings page. Sending the same plan twice changes nothing. It answers `{ "ok": true, "instalments": 2 }`.

| Status       | Meaning                                                                                 |
| ------------ | --------------------------------------------------------------------------------------- |
| `400`        | Invalid plan. The message names the field and the rule. The stored plan does not change |
| `401`, `403` | No valid authentication, a token without the `billing` scope, or a cross-site request   |
| `413`, `415` | More than 16 KiB, or not `application/json`                                             |

### Loading the plan from a script

A script needs a token with the `billing` scope. It can replace the plan and do nothing else: it reads neither the plan nor your consumption, and cannot push readings. `read` and `push` tokens that you already have get no access to billing.

1. **Create the token.** Once signed in to your instance, run this in the browser console and copy the `lw_...` token, which is shown only once:

   ```js
   await (
     await fetch('/api/tokens', {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({ name: 'Billing script', scope: 'billing' }),
     })
   ).json()
   ```

2. **Let the script through Cloudflare Access.** The Access application of your hostname stops a request that only has a Bearer token. If you already let the collector through, `api/ingest` has a **Bypass** policy and there is nothing to do. Otherwise add one for the path `api/ingest/billing` only: see "Letting Bearer clients through Access" in the [README](../README.md#letting-bearer-clients-through-access). The Worker still checks the token. To keep Access in front, give that path-limited application a **Service Auth** policy instead, and add the two `CF-Access-Client-*` headers of a service token to the request below.

3. **Send the plan**, here from a file that holds the example above:

   ```sh
   curl --fail-with-body -X PUT 'https://linkwatt.example.com/api/ingest/billing' \
     -H "Authorization: Bearer $LINKWATT_BILLING_TOKEN" \
     -H 'Content-Type: application/json' \
     --data-binary @plan.json
   ```

   Keep the token and the file out of any repository, and out of public logs.

Revoke the token with `DELETE /api/tokens/<id>` when you no longer need it.

### `GET /api/billing`

No parameter. `{ "plan": null, "forecast": null }` without a plan. Otherwise `plan` is as above, and `forecast` holds the fields below. A **range** is `{ "low", "value", "high" }`.

| Field                                  | Type           | Description                                                                                                                                                                                                                                     |
| -------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `today`, `estimate`                    |                | As in `/api/forecast`                                                                                                                                                                                                                           |
| `phase`                                | string         | `upcoming`, `active` or `ended`                                                                                                                                                                                                                 |
| `lastDay`, `periodDays`, `elapsedDays` |                | Day before the true-up, length of the period, and days that can be judged                                                                                                                                                                       |
| `toDate`                               | object         | `totalWh`, `buckets`, `cost` and `completeness`, as in `/api/summary`                                                                                                                                                                           |
| `payments.list`                        | array          | The instalments, with `state`: `recorded`, `assumed`, `unpaid` or `scheduled`                                                                                                                                                                   |
| `payments`                             | object         | `recordedEur`, `assumedEur`, `paidEur` (both), `unpaidEur`, `scheduledEur`, `scheduledCount`, `current` and `next` (null when none is left)                                                                                                     |
| `usage`                                | object         | `source` (`manual`, `detected` or null) and `since`. `detected`: `date`, `beforeWh`, `afterWh`. `basis`: `seasonal`, `recent` or null. `basisDays`, `basisStart`, `basisEnd`, `recentDays`, and `trend`, the factor applied to last year's days |
| `tariff`                               | object         | `from`: first tariff. `last`: the one that prices the last day. `changes`: dated changes still to come                                                                                                                                          |
| `missing`                              | string or null | Why there is no projected cost: `history`, `tariff` or `price`                                                                                                                                                                                  |
| `projection`                           | object or null | The full period: ranges `wh` and `eur`, `toDateWh` (gaps estimated), `energyEur`, `subscriptionEur`, `buckets`, `filledDays`, `futureDays`, `splitEstimated`. Amounts are null when `missing` is set                                            |
| `balance`                              | range or null  | Projected cost minus every payment. Positive: to pay. Negative: a refund                                                                                                                                                                        |
| `level`                                | range or null  | Amount of each remaining instalment that would bring the balance to 0. Null when none remains                                                                                                                                                   |
| `warning`                              | object         | `multiple`, `limitEur` and `exceeded`                                                                                                                                                                                                           |
| `supplier`                             | object         | `estimatedWh`, and `proratedWh` for the elapsed days                                                                                                                                                                                            |
| `next`                                 | object or null | The following year: `start`, `endExclusive`, ranges `eur` and `instalmentEur`, and `instalments`                                                                                                                                                |
| `series`                               | array          | Running totals at the end of a `date`, about weekly: `actualEur`, and the range `projectedEur` from the last elapsed day on                                                                                                                     |

It reads one row per day and never an interval, and calls no other service.
