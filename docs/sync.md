# Sync and history

## Daily sync

The Worker runs once a day at **08:05 UTC**: 09:05 in Paris in winter, 10:05 in summer. Cloudflare crons only use UTC, so the Paris time changes with the season. Enedis usually publishes a day the next morning around 08:00 Paris time, sometimes one or two hours later, sometimes the day after.

Each run does this, and a failing step does not stop the next one:

1. Fetch the previous day from Conso API: daily total, load curve and highest power. That is 3 calls.
2. Spend what is left of the day's budget, if anything, on recent missing days.
3. Fetch the weather and the Tempo colours, if they are configured.

| Secret            | Needed for                                             |
| ----------------- | ------------------------------------------------------ |
| `CONSO_API_TOKEN` | The daily sync. Get it from https://conso.boris.sh     |
| `CONSO_PRM`       | The daily sync. The 14-digit number of your meter      |
| `WEATHER_LAT`     | Optional. Latitude in decimal degrees, for the weather |
| `WEATHER_LON`     | Optional. Longitude in decimal degrees                 |

Set each one with `npx wrangler secret put NAME`. Without the first two, no call is made and the instance only holds what is imported or pushed. They are secrets because they are personal, and because a deployment deletes the plain variables that were added in the Cloudflare dashboard.

### Conso API budget

[Conso API](https://conso.boris.sh/blocage-ip) allows 2 to 3 calls per meter and per day, retries included. It blocks the IP addresses that exceed this, for months, and never unblocks them on request.

- The Worker makes at most **3 calls per Paris day**. Each one is counted in D1 before it leaves, whether it succeeds or not. The limit can be lowered, not raised.
- Only the cron calls Conso API. No route or setting can start a call.
- After a 403, a 429, a redirect or a web page in place of JSON, **all calls stop for 7 days**. One call is then tried. If it is refused too, the wait becomes 14 days, then 28. The reason is kept in `sync_job`. No setting lifts a ban.
- Workers share their outgoing IP addresses, so a ban can come from someone else's traffic. The import and push described below do not depend on the Worker's address.

### Missing days

A day is a gap while its data is absent, or while its load curve does not cover the whole day. Gaps are looked for over the last 14 days. A file or a push closes them too.

Retries use the calls left after the previous day, oldest gap first, several days per call (3 for the load curve, 14 for the others). A day is asked for at most once a day, and 5 times in all.

**With the default settings nothing is left for retries**: 3 datasets use the 3 calls. To make room, choose one of these:

- Fetch only the datasets you use. With `daily` and `load_curve`, one call per day is left for gaps.
- Import the missing days from your machine, as described below.

### Settings

These routes need Cloudflare Access. `PATCH` changes only the settings that it receives.

| Route                      | Purpose                                                                   |
| -------------------------- | ------------------------------------------------------------------------- |
| `GET /api/sync`            | Last success and last error per dataset, gaps, budget used, ban, settings |
| `GET /api/sync/settings`   | Current settings                                                          |
| `PATCH /api/sync/settings` | Change some of them, as JSON                                              |

| Setting            | Values                                                           | Default   |
| ------------------ | ---------------------------------------------------------------- | --------- |
| `consoDailyBudget` | 0 to 3. 0 pauses the calls to Conso API                          | 3         |
| `datasets`         | `daily`, `load_curve`, `max_power`, the most important one first | All three |

## Weather and Tempo

Both are optional, have their own budget of 2 calls per day and never use Conso API. If one fails, the error shows in `GET /api/sync` and the rest of the run goes on.

- **Weather:** [Open-Meteo](https://open-meteo.com/) gives the mean, lowest and highest temperature of the last 14 days. It is free for non-commercial use, under CC BY 4.0: credit it where you show the data. Coordinates saved in `/app/settings` take priority over `WEATHER_LAT` and `WEATHER_LON`. The location is rounded to two decimals, about 1 km, before it is sent. `GET /api/weather` adds heating degree days: 18 °C minus the average of the lowest and highest temperature, or 0 if that is negative.
- **Tempo:** [api-couleur-tempo.fr](https://www.api-couleur-tempo.fr/), a free community service without a key, gives the colour of each day. It is only called when a Tempo tariff is stored. History is completed by 60 days per run. RTE publishes the official calendar, but its API needs an account, so it is not used yet.

## Importing a history

The Worker never downloads a history: that would take many more calls than its budget. `npm run import` runs on your own machine, reads or downloads the data, splits it with `chunkBundle()` and sends it to your instance. Sending the same data twice changes nothing.

### Before you start

1. Clone the repository, then run `npm ci` with Node.js 24.
2. Create a `push` token. `POST /api/tokens` needs Cloudflare Access, so run this in the browser console on your instance, once signed in:

   ```js
   await (
     await fetch('/api/tokens', {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({ name: 'Import', scope: 'push' }),
     })
   ).json()
   ```

3. Let the token reach the Worker: see "Letting Bearer clients through Access" in the [README](../README.md).
4. Write these lines in `.import.env`, which git ignores:

   ```sh
   CONSO_PRM=
   LINKWATT_PUSH_TOKEN=
   # Only to download from Conso API
   CONSO_API_TOKEN=
   ```

### Daily totals and highest power: download over a few days

Each call gets 179 days, so 3 years of both take 14 calls, or 5 days.

1. Pause the Worker, because its calls count towards the same daily limit: send `{ "consoDailyBudget": 0 }` to `PATCH /api/sync/settings`.
2. The next day, run this command, then once a day until it says that the history is complete:

   ```sh
   npm run import -- fetch --start 2024-01-01 --url https://linkwatt.example.com
   ```

3. Set `consoDailyBudget` back to 3.

The command makes at most 3 calls a day, one minute apart, and stops at the first failure. After a ban it refuses to run for 7 days. It keeps its count and one file per call in `linkwatt-history/`: do not delete that folder before you have finished. `--datasets load_curve` also works, but 2 years need 105 calls, or 35 days.

Enedis keeps about 36 months of daily data and 24 months of load curve. A range that it refuses is reported, then skipped.

### Load curve: use Conso Downloader

[Conso Downloader](https://github.com/bokub/conso-downloader) is a Chrome extension by the author of Conso API, who recommends it for this. It reads your whole load curve from your Enedis account in one go, without calling Conso API. It has no daily totals. Do this last, so that it also covers the days when the Worker was paused. Send its CSV file as it is:

```sh
npm run import -- push --url https://linkwatt.example.com historique_conso_*.csv
```

Two years of half-hourly data take about 245 requests to your instance.

### Files

Without `--url`, `fetch` only writes the files. Each one is a bundle of raw Conso API responses, the format described in the README. `push` sends them later, and also takes a folder or a response saved by another tool:

```sh
npm run import -- push --url https://linkwatt.example.com linkwatt-history
```

These files hold your consumption and your PRM. Keep them private.

## Push endpoint

`POST /api/ingest/push` takes one bundle, from this command or from a collector at home.

```http
POST /api/ingest/push
Authorization: Bearer lw_...
Content-Type: application/json
X-Linkwatt-Meter: <fingerprint>

{ "daily": { "grandeur": [] } }
```

| Status       | Meaning                                                                      |
| ------------ | ---------------------------------------------------------------------------- |
| `200`        | Stored. `{ "stored": { "daily": 1 } }` gives the number of rows per dataset  |
| `400`        | Malformed data or meter, or no indication of the meter                       |
| `401`, `403` | Missing or revoked token, or a token without the `push` scope                |
| `409`        | The data comes from another meter                                            |
| `413`        | More than 150 points (`MAX_BUNDLE_POINTS`) or 64 KiB. Split it and try again |
| `415`        | Not `application/json`                                                       |

An instance holds a single meter, so each push must say which one it comes from. Conso API responses already do, in `idPrm` (14 digits). Otherwise send `X-Linkwatt-Meter`, the SHA-256 in hexadecimal (64 characters) of `linkwatt:` followed by the PRM. Never put the PRM itself in this header. The first meter to provide data is remembered by this fingerprint, and any other one is refused. A fingerprint is not anonymous, since every PRM can be tried.

To reuse an instance for another meter, empty the tables `day`, `interval`, `max_power` and `sync_job_day`, then delete the `meter_fingerprint` row from `settings`.

## Trying it locally

`npm run dev` runs no cron. This starts one by hand:

```sh
curl http://localhost:8787/cdn-cgi/local/scheduled
```

Leave `CONSO_API_TOKEN` empty in `.dev.vars`: a real one would spend real calls.
