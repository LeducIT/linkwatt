# Sync and history

Conso API is called every day by one of these two:

- **The [external collector](#external-collector)**, recommended. A GitHub Actions workflow, or a machine at home, makes the calls and pushes the data. The [README](../README.md#daily-sync) explains how to set it up step by step.
- **The Worker's own cron**, described first. Workers share their IP addresses, and Conso API may answer them with HTTP 403.

The cron also fetches the weather and the Tempo colours, in both cases.

## Worker cron

The Worker runs once a day at **08:05 UTC**: 09:05 in Paris in winter, 10:05 in summer. Cloudflare crons only use UTC, so the Paris time changes with the season. Enedis usually publishes a day the next morning around 08:00 Paris time, sometimes one or two hours later, sometimes the day after.

Each run does this, and a failing step does not stop the next one:

1. Fetch the previous day from Conso API: daily total, load curve and highest power. That is 3 calls.
2. Spend what is left of the day's budget, if anything, on recent missing days.
3. Fetch the weather and the Tempo colours, if they are configured.

| Worker secret     | Needed for                                             |
| ----------------- | ------------------------------------------------------ |
| `CONSO_API_TOKEN` | The Worker's calls. Get it from https://conso.boris.sh |
| `CONSO_PRM`       | The Worker's calls. The 14-digit number of your meter  |
| `WEATHER_LAT`     | Optional. Latitude in decimal degrees, for the weather |
| `WEATHER_LON`     | Optional. Longitude in decimal degrees                 |

Set each one with `npx wrangler secret put NAME`. Without the first two, the Worker does not call Conso API, and the instance only holds what is imported or pushed. The external collector does not need them: it has its own. They are secrets because they are personal, and because a deployment deletes the plain variables that were added in the Cloudflare dashboard.

### Conso API budget

[Conso API](https://conso.boris.sh/blocage-ip) allows 2 to 3 calls per meter and per day, retries included. It blocks the IP addresses that exceed this, for months, and never unblocks them on request.

- An instance allows at most **3 calls per Paris day**, for the Worker and the [external collector](#external-collector) together. Each one is counted in D1 before it leaves, whether it succeeds or not. The limit can be lowered, not raised.
- Only the cron makes the Worker call Conso API. No route or setting can start a call.
- Calls never overlap. One whose outcome is unknown, because the run died, stops the others until the next day.
- After a 403, a 429, a redirect or a web page in place of JSON, **all calls stop for 7 days**. One call is then tried. If it is refused too, the wait becomes 14 days, then 28. The reason is kept in `sync_job`. No setting lifts a ban.
- Workers share their outgoing IP addresses, so a ban can come from someone else's traffic. The external collector, the import and the push described below do not depend on the Worker's address.

### Missing days

A day is a gap while its data is absent, or while its load curve does not cover the whole day. Gaps are looked for over the last 14 days. A file or a push closes them too.

Retries use the calls left after the previous day, oldest gap first, several days per call (3 for the load curve, 14 for the others). A day is asked for at most once a day, and 5 times in all.

**With the default settings nothing is left for retries**: 3 datasets use the 3 calls. To make room, choose one of these:

- Fetch only the datasets you use. With `daily` and `load_curve`, one call per day is left for gaps.
- Import the missing days from your machine, as described below.
- Use the external collector, which has no such limits.

### Settings

These routes need Cloudflare Access. `PATCH` changes only the settings that it receives.

| Route                      | Purpose                                                                   |
| -------------------------- | ------------------------------------------------------------------------- |
| `GET /api/sync`            | Last success and last error per dataset, gaps, budget used, ban, settings |
| `GET /api/sync/settings`   | Current settings                                                          |
| `PATCH /api/sync/settings` | Change some of them, as JSON                                              |

| Setting                | Values                                                                                | Default   |
| ---------------------- | ------------------------------------------------------------------------------------- | --------- |
| `consoDailyBudget`     | 0 to 3. The Worker makes no call once the day's total reaches it. 0 pauses the Worker | 3         |
| `collectorDailyBudget` | 0 to 3. The same for the external collector. 0 pauses it                              | 3         |
| `datasets`             | `daily`, `load_curve`, `max_power`, the most important one first. Applies to both     | All three |

To send a setting, open your instance, sign in, and run this in the browser console:

```js
await (
  await fetch('/api/sync/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ consoDailyBudget: 0 }),
  })
).json()
```

## External collector

`scripts/collector.ts` calls Conso API from outside Cloudflare and pushes the data to your instance. It also fetches a long history without any manual step. The workflow [`collect.yml`](../.github/workflows/collect.yml) runs it on GitHub Actions every day at 10:43, Paris time. It is off until you add its secrets.

The instance decides what to fetch and counts the calls. The script keeps nothing, so a missed or failed run needs no repair: the next one fetches what is missing.

### Setup

The [README](../README.md#set-up-the-github-actions-collector) gives the same steps with more details, from the fork to the first check.

1. Deploy this version of the Worker, then let the token reach it: `api/ingest` needs a **Bypass** policy in Cloudflare Access. See "Letting Bearer clients through Access" in the [README](../README.md). It also covers the collector's endpoints, so an existing Bypass needs no change.
2. Create a token with the `push` scope, as in [Before you start](#before-you-start).
3. Pause the Worker's own calls with `{ "consoDailyBudget": 0 }`, as shown above. Weather and Tempo colours go on. Without this, the Worker runs first and uses the 3 calls of the day.
4. Under **Settings → Secrets and variables → Actions**, add four repository secrets:

   | Secret                | Value                                                                |
   | --------------------- | -------------------------------------------------------------------- |
   | `CONSO_API_TOKEN`     | Your token from https://conso.boris.sh                               |
   | `CONSO_PRM`           | The 14-digit number of your meter                                    |
   | `LINKWATT_PUSH_TOKEN` | The `lw_...` token of step 2                                         |
   | `LINKWATT_URL`        | The address of your instance, such as `https://linkwatt.example.com` |

5. In a fork, open the **Actions** tab and enable the workflows: GitHub disables scheduled ones there.
6. If the Worker was refused by Conso API less than 7 days ago, read [A ban received by the Worker](#a-ban-received-by-the-worker).
7. Start a first run with **Actions → Collect → Run workflow**.

Scheduled workflows run on the default branch only. Without any secret the run succeeds and does nothing. With only some of them, it fails with `configuration incomplete`.

A manual run follows the same rules as a scheduled one: it cannot exceed the calls of the day, and does not ask twice for the same days.

### What it fetches

Every run asks the instance which days are missing. A daily total counts as present once Enedis has published it, a load curve once it covers the whole day, and the highest power once it is stored. Files, Conso Downloader and pushes count like any other source, so nothing is fetched twice.

- **Recent days.** One call brings yesterday and the earlier missing days that fit: 7 days of load curve, or 179 days of the others.
- **Gaps.** Every older missing day since your instance holds data, however long the outage lasted, including those that the Worker gave up after 5 attempts.
- **History.** Then the days before, from the newest to the oldest, one dataset after the other: the 36 months or so of `daily`, then those of `max_power`, then the 24 months of `load_curve`. One call brings 6 months of daily totals, which matter most.

Three datasets every day would use the three calls and leave no room for the history. So four things take turns, and the one that has waited longest goes first: the recent days of each dataset, and gaps or history. Each of them gets 3 days out of 4. A dataset that skips a day loses nothing: its next call brings both days. With fewer calls or datasets the same rule applies, and nothing can wait forever. The calls for recent days are made first in a run, so that a failing call for old days cannot stop them.

With the default settings, daily totals are complete after about 10 days, and highest power after about 3 weeks. A load curve of 24 months needs more than 100 calls, or about 4 months. **To get it at once, [use Conso Downloader](#load-curve-use-conso-downloader)**: the collector then only fills what is left.

#### A load curve that starts late

Enedis often has a load curve for a few months only, for instance since hourly collection was enabled. Asking for all the weeks before would take about 100 calls for nothing:

- After 3 weeks in a row without data, the collector stops going week by week. It asks for one week every 3 months, further back, but not in the oldest month, which Enedis is about to drop.
- When such a week has data, the collector asks for the weeks above it until one is empty, then goes on below it.
- The weeks that were skipped stay listed as missing, but are not asked for. A load curve that lasted less than 3 months between two of those tries can be missed. [Import it](#load-curve-use-conso-downloader) if you know of one.

Weeks that ended less than 30 days ago do not count, since their data may only be late.

What does not come back complete:

| Answer                                          | What happens                                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| A recent day is empty or partial                | It is asked for again the next day, 4 times, then after 7, 14, 30 and 90 days                             |
| An older day is partial                         | It is asked for again after 7, 30, then every 90 days, and does not delay the rest                        |
| An old range is empty, or Enedis says so        | It is left alone, then checked once more after 90 days. A range is old when it ended 30 days ago or more  |
| Enedis says that a range is older than it keeps | Its first day is written off. The next calls halve the range, so the days still available are all fetched |

No available day is given up for good. A day leaves the list when it is stored, or when it is older than what Enedis keeps. `GET /api/sync` lists the gaps of the last 14 days only. To make the collector ask again for the ranges that it left alone, run `npx wrangler d1 execute linkwatt --remote --command "DELETE FROM conso_unavailable"`.

If the load curve always stays empty, check that hourly collection is enabled in your Enedis account.

### Failures and bans

GitHub notifies the person who last changed the schedule in the workflow file, as set in their GitHub notification settings. A run fails, and stops at once, when:

- Conso API refuses a call or does not answer. It is not asked again before the next day;
- the instance does not answer, refuses the token, or fails to store a push. What was stored stays, and the rest remains a gap;
- a secret is missing or invalid;
- Node.js emits a warning or anything unexpected happens.

After a refusal that looks like a ban, neither the collector nor the Worker calls for 7 days, then 14, then 28. The run that was refused fails. The next ones succeed with `back-off active` until the wait is over, so you get one notification per refusal. A run also succeeds when the calls of the day are used, or when nothing is missing.

GitHub runners share their addresses too, so they can also be blocked. In that case, run the collector [on another machine](#on-another-machine).

A cancelled run, or one that dies during a call, does not report how the call ended. It may have been refused, so the instance allows no other one before the next day.

### Messages

The logs of a public repository are public. The script therefore only prints messages from the fixed list below, sometimes with the class of an HTTP status, such as `(4xx)`. It never prints a dataset, a date, a count, an address, an identifier, a measure or the text of an error, and it writes no file, artifact, cache or job summary. In GitHub Actions it also asks the runner to mask the four secrets, the host name of the instance and the meter fingerprint. This is a second protection only.

Details stay in your instance: `GET /api/sync` shows the exact status of the last failure of each dataset, the ban, and the budget.

| Message                                                                        | Run     | Meaning                                                                                                                                                        |
| ------------------------------------------------------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync ok`                                                                      | Success | The planned calls were made and stored. Enedis may have had nothing to give for some days: they stay missing                                                   |
| `nothing to fetch`                                                             | Success | No day is missing, or none is left to ask for now                                                                                                              |
| `collector not configured`                                                     | Success | None of the four secrets exists                                                                                                                                |
| `collector paused`                                                             | Success | `collectorDailyBudget` is 0                                                                                                                                    |
| `daily budget used`, `already asked today`                                     | Success | Nothing more can be asked for before tomorrow                                                                                                                  |
| `another call is pending`                                                      | Success | A call is in progress, or was never reported. No other one before tomorrow                                                                                     |
| `back-off active`                                                              | Success | Conso API refused an earlier run                                                                                                                               |
| `worker ban active`                                                            | Failure | See [A ban received by the Worker](#a-ban-received-by-the-worker)                                                                                              |
| `configuration incomplete`                                                     | Failure | At least one of the four secrets is missing                                                                                                                    |
| `configuration invalid`                                                        | Failure | A secret has the wrong form: a PRM has 14 digits, a push token starts with `lw_`, the address is an `https://` origin without a path, and no value has a space |
| `coverage failed`, `reservation failed`, `push failed`, `outcome not recorded` | Failure | The request to your instance that failed. A line below may say why                                                                                             |
| `instance unreachable`                                                         | Failure | No answer                                                                                                                                                      |
| `instance redirected the request`                                              | Failure | Usually Cloudflare Access: `api/ingest` needs a Bypass policy                                                                                                  |
| `push token refused`                                                           | Failure | The token is wrong, revoked or without the `push` scope, or the Worker is older than the collector                                                             |
| `meter mismatch`                                                               | Failure | The instance holds another meter                                                                                                                               |
| `upstream refused`                                                             | Failure | Conso API answered with a 403, a 429, a redirect or something else than JSON. The back-off starts                                                              |
| `upstream token refused`                                                       | Failure | Conso API answered 401: check `CONSO_API_TOKEN`                                                                                                                |
| `upstream failed`, `upstream unreachable`, `upstream data invalid`             | Failure | Another error of Conso API, no answer, or data that cannot be read. Tried again the next day                                                                   |
| `runtime warning`                                                              | Failure | Node.js emitted a warning. The run was completed: use the latest Node.js 24                                                                                    |
| `run interrupted`                                                              | Failure | The run was cancelled or stopped                                                                                                                               |
| `unexpected error`                                                             | Failure | Anything else                                                                                                                                                  |

### A ban received by the Worker

Conso API blocks addresses. A ban received by the Worker says nothing about the address of the collector, but by default it stops both, and the collector fails with `worker ban active`. If the collector runs from another address, allow it to start without waiting. In the browser console of your instance, once signed in:

```js
await (await fetch('/api/sync/collector/ignore-worker-ban', { method: 'POST' })).json()
```

- The Worker stays banned until the same date. Nothing is erased.
- Only the current ban is ignored, and only by the collector. The next refusal, whoever receives it, stops both again.
- This route needs Cloudflare Access: the `push` token cannot use it. It does not work for a ban that the collector received.

### When GitHub stops the schedule

GitHub [disables the scheduled workflows](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows) of a public repository after 60 days without activity. The workflow does not try to prevent it: GitHub documents no supported way, and it has taken down a widely used action that did so. Choose one of these instead:

- Re-enable it when it happens: **Actions → Collect → Enable workflow**, or `gh workflow enable collect.yml`. Every trigger stops while it is disabled, manual runs included. The next run then fetches all the missing days.
- Run it from a private copy of the repository. The rule only concerns public ones.
- Run it on another machine.

In `GET /api/sync`, `collector.lastSeenAt` is the time of the last run that reached the instance, and `collector.silent` becomes true after two and a half days without any.

### On another machine

A home server or a NAS with Node.js 24 can run the same script. There is nothing to install:

```sh
git clone https://github.com/LeducIT/linkwatt.git
cd linkwatt
node --env-file=.collector.env scripts/collector.ts
```

`.collector.env` holds the four variables, one `NAME=value` per line. Git ignores it. Keep it private, with `chmod 600`. Then run the command once a day after 10:30, for instance with cron. Its exit code is not 0 when it fails.

Use one collector at a time, and disable the workflow. Two of them stay within the calls of the day, but only the first one has something to do.

### Going back to the Worker

1. Disable the workflow in the **Actions** tab, or send `{ "collectorDailyBudget": 0 }`.
2. Send `{ "consoDailyBudget": 3 }`.

A ban that is still in force also applies to the Worker.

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

This command keeps **its own count**, in a file on your machine. The instance does not know about its calls. The [external collector](#external-collector) does the same work without this step.

1. Pause everything else, because its calls count towards the same daily limit: send `{ "consoDailyBudget": 0, "collectorDailyBudget": 0 }` to `PATCH /api/sync/settings`.
2. The next day, run this command, then once a day until it says that the history is complete:

   ```sh
   npm run import -- fetch --start 2024-01-01 --url https://linkwatt.example.com
   ```

3. The day after the last call, set back to 3 the one that you use: `consoDailyBudget` for the Worker, or `collectorDailyBudget` for the collector.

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

## Collector endpoints

The external collector uses three more routes, with the same `push` token and the `X-Linkwatt-Meter` header. They answer with dates, counts and fixed codes, never with a measure or the meter.

| Route                      | Purpose                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET /api/ingest/coverage` | Missing days per dataset, calls left, ban, and the calls to make now in `next`                               |
| `POST /api/ingest/reserve` | Counts one call and allows it: `{ "dataset", "start", "end", "lane" }`, `end` excluded. `201` gives its `id` |
| `POST /api/ingest/outcome` | Reports how the call ended: `{ "id", "result", "status" }`                                                   |

`reserve` answers `409` when the call must not be made: `paused`, `banned`, `busy`, `budget_used`, `already_asked`, `dataset_disabled` or `other_meter`. Without a `201`, do not call Conso API. A reserved call counts even if it is never made, and no other one is allowed before its outcome is reported or the next day.

## Trying it locally

`npm run dev` runs no cron. This starts one by hand:

```sh
curl http://localhost:8787/cdn-cgi/local/scheduled
```

Leave `CONSO_API_TOKEN` empty in `.dev.vars`: a real one would spend real calls.
