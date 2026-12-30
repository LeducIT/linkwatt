# Linkwatt

Self-hostable dashboard for French Linky smart-meter electricity consumption. One Cloudflare Worker and one D1 database, designed for the free tier.

> **Rewrite in progress.** This branch holds the public site and the foundation, authentication and domain layers of version 2: toolchain, database schema, ingest layer, Cloudflare Access JWT verification, revocable API tokens, tariffs, costs, aggregates and tests. It also stores the meter's data every day, from a [GitHub Actions collector](#daily-sync) or the Worker itself, and accepts pushed data. The public page at `/` uses fictional data and makes no external requests. The private dashboard is at `/app` behind Cloudflare Access. The full demo comes back in the next pull requests.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/LeducIT/linkwatt)

## Local development

Use Node.js 24 and npm. Wrangler is installed by the project, and no Cloudflare account is needed.

```sh
npm ci
npm run dev
```

`npm run dev` builds the app, applies the migrations to a local D1 and prints a loopback URL. Run `npx vite build --watch` in another terminal while changing the UI. To bypass Cloudflare Access locally, copy `.dev.vars.example` to `.dev.vars`, leave `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` empty, and uncomment `DEV_AUTH_BYPASS=1`.

```sh
npm run format:check
npm run typecheck
npm test
npm run build
npm run build:site
npm run test:e2e
```

GitHub Actions runs these six commands on every pull request. The `npm test` tests run the Worker on workerd with a real local D1, through Miniflare. They never reach the network. `npm run test:e2e` checks the dashboard in headless Chromium, against a mocked API or the real Worker on an invented history; install the browser once with `npx playwright install chromium`.

| Path                      | Content                                                                     |
| ------------------------- | --------------------------------------------------------------------------- |
| `src/domain/`             | Pure code: Enedis parsing, Paris time, tariffs, costs, aggregates, forecast |
| `src/worker/`             | Hono app                                                                    |
| `src/worker/auth/`        | Cloudflare Access JWT verification, revocable Bearer tokens, route policy   |
| `src/worker/ingest/`      | Data sources and storage                                                    |
| `src/worker/sync/`        | Cron and collector: Conso API budget, gaps, weather, Tempo, status          |
| `src/worker/consumption/` | Day rollup, and the read-only API                                           |
| `scripts/`                | `npm run import`: history import. `collector.ts`: external daily collector  |
| `src/ui/`                 | React app, built by Vite into `dist/client`                                 |
| `wrangler.site.jsonc`     | Optional static-only Worker for the public page, built into `dist/site`     |
| `migrations/`             | D1 schema                                                                   |

## Public site

Wrangler serves the Vite build at `/`. The page starts in French and follows the system color scheme until the theme button is used. The language and theme buttons switch the current view without storing preferences. The preview uses only invented examples in `src/ui/Preview.tsx`. It reads neither D1 nor the API. The Manrope font is served locally under the [SIL Open Font License](public/manrope-license.txt).

The page is public at the Worker. A hostname-wide Cloudflare Access application can still require sign-in before requests reach it. The Deploy button targets the repository’s default branch, which can differ from this development version.

Two options separate the page from a private instance. Both are off by default:

- **Host the page on its own.** `npm run deploy:site` publishes it as a second, static-only Worker (`linkwatt-site`) without database, secret, cron or dashboard. To deploy it from GitHub, set the repository variable `DEPLOY_PUBLIC_SITE=true`. See [docs/deploy.md](docs/deploy.md#hosting-the-public-site-separately).
- **Open the dashboard at `/`.** Set the Worker secret `ROOT_REDIRECT_TO_APP` to `1` and your instance redirects `/` to `/app`. See [docs/deploy.md](docs/deploy.md#opening-the-dashboard-at-).

View the default French page on desktop ([light](docs/screenshots/desktop-light.png), [dark](docs/screenshots/desktop-dark.png)) or mobile ([light](docs/screenshots/mobile-light.png), [dark](docs/screenshots/mobile-dark.png)).

## Authentication

Linkwatt fails closed on every protected route when authentication is missing, invalid or misconfigured:

- **Public routes**: `/` (or its [redirect to `/app`](docs/deploy.md#opening-the-dashboard-at-)), `/demo/*`, `/api/health`, `/api/demo/*`.
- **Cloudflare Access** (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie): verified with Web Crypto (`RS256`) against `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` (cached for 5 minutes, refreshed on an unknown `kid` at most every 30 seconds, abandoned after 5 seconds if the endpoint does not answer), validating signature, `aud`, `iss`, `exp` and `nbf`. Required for settings, sync, token management (`/api/tokens`), [billing](#instalments-and-true-up) and write routes.
- **API / MCP Bearer tokens** (`Authorization: Bearer lw_...`): SHA-256 hashed in D1 (`api_token`, never stored in plaintext) and verified in constant time. `read` tokens access read-only `/api/*` and `/mcp` routes, except billing; `push` tokens are scoped to `POST /api/ingest/*` and `GET /api/ingest/coverage`, which holds no measure; `billing` tokens can only replace the billing plan with `PUT /api/ingest/billing`, and read nothing.
- **Local dev bypass**: setting `DEV_AUTH_BYPASS=1` in `.dev.vars` bypasses Cloudflare Access only on loopback requests (`localhost`, `127.0.0.1`, `::1`) and only when `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are unset.

## Data source

To collect your data every day, follow [Daily sync](#daily-sync).

Linkwatt is built on [Conso API](https://conso.boris.sh/), a free open-source gateway to the Enedis "Mesure synchrone v2" service.

```http
GET https://conso.boris.sh/api/consommation_quotidienne?pointId=PRM&dateDebut=YYYY-MM-DD&dateFin=YYYY-MM-DD
Authorization: Bearer TOKEN
```

| Dataset      | Endpoint                          | Notes                                                            |
| ------------ | --------------------------------- | ---------------------------------------------------------------- |
| `daily`      | `consommation_quotidienne`        | Wh, history about 36 months                                      |
| `load_curve` | `courbe_de_charge_consommation`   | Average power in W, max 7 days per call, history about 24 months |
| `max_power`  | `puissance_conso_max_quotidienne` | VA, with the time of the peak                                    |

`dateDebut` is inclusive and `dateFin` is exclusive. The PRM is 14 digits. A day is usually published the next morning, sometimes a day later. Load-curve points are stamped in Paris time at the end of their interval, every 60 or 30 minutes depending on the meter. Hourly collection must be enabled in the Enedis customer space, otherwise the load curve is empty.

Conso API asks for at most 2 to 3 calls per day and [blocks IP addresses](https://conso.boris.sh/blocage-ip) that call too often. Workers share their outgoing IP addresses, so a Worker may be blocked because of other people's traffic. This is why sources are interchangeable.

## Ingest sources

`ingest(db, source)` in `src/worker/ingest/` reads one source, stores the result and records the outcome in `sync_job`, in a single transaction. Reading the same data twice changes nothing.

| Source                       | Reads                                        |
| ---------------------------- | -------------------------------------------- |
| `consoSource(request)`       | One call from the Worker to Conso API        |
| `bundleSource('file', body)` | A file provided by the user                  |
| `bundleSource('push', body)` | A request from a collector running elsewhere |

A bundle holds raw Conso API responses keyed by dataset:

```json
{ "daily": { "grandeur": [] }, "load_curve": { "grandeur": [] }, "max_power": { "grandeur": [] } }
```

One `file` or `push` request holds at most 150 points (`MAX_BUNDLE_POINTS`), all datasets and null readings included, to fit the 10 ms of CPU of a Workers Free request. That is 3 days of half-hourly load curve, so even one 7-day Conso API response (up to 338 points) is too large. A longer history is split by `chunkBundle()` before it is sent. It runs where the history is (command line, browser or home collector), never in the Worker. The limit rests on local measurements and still has to be confirmed on a deployed Worker.

## Daily sync

Something has to ask Conso API for the previous day, every day. There are two ways to do it, and both store the data in your instance:

| Way                                   | Calls Conso API from          | When to choose it                                                            |
| ------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------- |
| **GitHub Actions**, recommended       | A GitHub runner               | By default. It also catches up missed days and fetches the history by itself |
| [Worker cron](#using-the-worker-cron) | Cloudflare's shared addresses | You prefer a single service, and Conso API accepts its calls                 |

Conso API [blocks by IP address](https://conso.boris.sh/blocage-ip). Cloudflare Workers share their outgoing addresses, so other people's traffic can get yours blocked: the cron then receives HTTP 403. This has been observed in practice. It does not happen to everyone, and GitHub's addresses are shared too, but the same collector can also run [at home](#from-a-private-repository-or-at-home).

### Set up the GitHub Actions collector

The workflow [`collect.yml`](.github/workflows/collect.yml) runs every day at 10:43, Paris time. It does nothing until you add its secrets.

1. **Get your own copy of the repository.** Either fork it and [deploy it](#deployment), or use the [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/LeducIT/linkwatt) button, which creates a repository in your account. In both cases, check that the default branch holds `.github/workflows/collect.yml`: scheduled workflows only run from there. If it is missing, use a fork.

   Leave `CONSO_API_TOKEN` and `CONSO_PRM` empty when the button asks for them: they are for the Worker cron only.

2. **Protect the instance with Cloudflare Access**, as described in [Deployment](#deployment), and sign in to it.

3. **Let the collector through Access.** Add a Bypass policy for the path `api/ingest`: see [Letting Bearer clients through Access](#letting-bearer-clients-through-access). The Worker still asks for a token there.

4. **Create a Linkwatt token with the `push` scope.** It can send data and read which days are missing, but not your consumption. On your instance, once signed in, run this in the browser console and copy the `lw_...` token, which is shown only once:

   ```js
   await (
     await fetch('/api/tokens', {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({ name: 'Collector', scope: 'push' }),
     })
   ).json()
   ```

5. **Pause the Worker's own calls to Conso API**, in the same console. Otherwise the Worker runs first and uses the calls of the day. Weather and Tempo colours go on.

   ```js
   await (
     await fetch('/api/sync/settings', {
       method: 'PATCH',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({ consoDailyBudget: 0 }),
     })
   ).json()
   ```

6. **Add four repository secrets** under **Settings → Secrets and variables → Actions → New repository secret**. Use secrets, not variables: variables are not hidden.

   | Secret                | Value                                                                                    |
   | --------------------- | ---------------------------------------------------------------------------------------- |
   | `CONSO_API_TOKEN`     | Your personal token from https://conso.boris.sh                                          |
   | `CONSO_PRM`           | The 14-digit number of your meter                                                        |
   | `LINKWATT_PUSH_TOKEN` | The `lw_...` token of step 4                                                             |
   | `LINKWATT_URL`        | The address of your instance, without a path. For example `https://linkwatt.example.com` |

7. **Enable Actions.** In a fork, open the **Actions** tab and accept to enable the workflows. Then select **Collect** and, if GitHub shows it as disabled, **Enable workflow**: a fork starts with its scheduled workflows off.

8. **Run it once**: **Actions → Collect → Run workflow**.

9. **Check that it works.** The run is green and its log ends with `sync ok`, then the first days appear in the dashboard at `/app`. A green run that says `collector not configured` found no secret. `daily budget used` means that the Worker already made the calls of the day: wait for the next run. [docs/sync.md](docs/sync.md#messages) explains every message.

### What happens next

- **Missed days are caught up.** After a failed run, a GitHub outage or a long pause, the next runs ask the instance which days are missing and fetch them, however old they are. You have nothing to repair.
- **The history fills up little by little**, from the newest day to the oldest: first about 36 months of daily totals, then as much of the highest power, then 24 months of load curve. The first two take about 3 weeks, the load curve up to 4 months. To get the load curve at once, [import it with Conso Downloader](docs/sync.md#load-curve-use-conso-downloader).
- **At most 3 calls to Conso API are made per day**, as it asks. The instance counts them for the Worker and the collector together, so running the workflow again cannot exceed the limit. Only `npm run import -- fetch` [counts apart](docs/sync.md#daily-totals-and-highest-power-download-over-a-few-days).
- **The logs say nothing about you.** Those of a public repository can be read by anyone. The collector only prints fixed messages such as `sync ok` or `upstream refused (4xx)`: never a date, a measure, a meter number, an address, a token or the text of an error. It writes no file, artifact or cache. The times and results of the runs are still visible.
- **A failed run is reported by GitHub**, by email or on the site, according to your notification settings.
- **GitHub stops the schedule** of a public repository after 60 days without activity. [Enable it again](docs/sync.md#when-github-stops-the-schedule) in the **Actions** tab: the next run catches up.

### From a private repository or at home

The same collector can run elsewhere. The steps above do not change, except for where it runs. Use one collector at a time, and disable the workflow in the other places.

- **In a private repository**, the logs are private and the 60-day rule does not apply. The runs use one or two of the Actions minutes included in your GitHub plan each day. A fork of a public repository cannot be made private, so create an empty private repository and push a copy to it:

  ```sh
  git clone --bare https://github.com/LeducIT/linkwatt.git
  cd linkwatt.git
  git push --mirror https://github.com/YOUR-NAME/YOUR-PRIVATE-REPOSITORY.git
  ```

  Then add the four secrets there. Disable the **Deploy** workflow if you deploy in another way.

- **On a home server, a NAS or a Raspberry Pi**, the calls leave from your own IP address. It needs Node.js 24 and nothing to install: put the four values in a file, then start `node --env-file=.collector.env scripts/collector.ts` once a day. See [On another machine](docs/sync.md#on-another-machine).

### If Conso API answers 403

The run fails with `upstream refused (4xx)`, and `GET /api/sync` shows the exact status to you alone. It usually means that the IP address is blocked.

1. **Stop calling.** Do not run the workflow again to try your luck, and do not call Conso API with another tool.
2. **Respect the back-off.** The instance refuses any call for 7 days, then allows one. If that one is refused too, it waits for 14 days, then 28. No setting shortens this. The days missed meanwhile are fetched afterwards.
3. **Do not disguise the caller**: no other User-Agent, no proxy or VPN, no new token. Conso API is free and run by one person, who [does not unblock addresses on request](https://conso.boris.sh/blocage-ip). A block can last for months.
4. **If it happens again, collect from home**, on a machine whose IP address is not shared. Some Internet providers also share one address between several customers: ask yours for a dedicated one if needed.

If the Worker received the 403 before you set up the collector, the run says `worker ban active`. That block concerns Cloudflare's address: see [A ban received by the Worker](docs/sync.md#a-ban-received-by-the-worker).

### Using the Worker cron

The Worker can make the calls itself, without GitHub. A cron trigger runs every day at 08:05 UTC (09:05 in Paris in winter, 10:05 in summer) and fetches the previous day in 3 calls, the daily maximum. It only calls Conso API if it has these two secrets, which the collector does not need:

```sh
npx wrangler secret put CONSO_API_TOKEN
npx wrangler secret put CONSO_PRM
```

It looks for missing days over the last 14 days only, and does not fetch the history. If you had paused it, send `{ "consoDailyBudget": 3 }` as in step 5, and disable the **Collect** workflow. The cron also fetches the weather and Tempo colours, whichever way you choose.

`GET /api/sync` shows the last success, the missing days, the budget and any ban. `npm run import` brings in older data from your own machine. [docs/sync.md](docs/sync.md) covers the settings, weather, Tempo colours, the history import, the push endpoint and the collector in detail.

## Aggregates API

These routes are read-only and need Cloudflare Access or a `read` token. Energy is in Wh and amounts in EUR. An invalid or unknown parameter answers `400`. [Billing](docs/api.md#billing) has its own routes, behind Access only. See the [full reference](docs/api.md), or connect an AI assistant to the [MCP server](docs/mcp.md).

| Route                                           | Returns                                                                                             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /api/summary?period=month&date=YYYY-MM-DD` | The `day`, `week` (ISO, from Monday), `month` or `year` that contains `date`, and the one before it |
| `GET /api/forecast`                             | Month to date, and an estimate of the whole month                                                   |
| `GET /api/anomalies?date=YYYY-MM-DD&days=30`    | Unusual days and power warnings of the `days` (1 to 92) up to `date`, included                      |
| `GET /api/weather?date=YYYY-MM-DD&days=30`      | Daily temperatures and heating degree days, over the same kind of range                             |

`date` defaults to today in Paris and `period` to `month`. A summary holds the energy and cost by price (`base`, `hp`, `hc`, `blue_hp`...), the prorated subscription, the highest power, the night base load and one entry per day, or per month for a year. A `day` also holds the cost of each interval.

**A cost never leaves known energy out.** Each day uses the total published by Enedis, and falls back to its load curve only when there is none.

| Situation                                               | Result                                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| The load curve covers the whole day                     | Its peak and off-peak split is scaled to the daily total                                |
| It does not, but the daily total is known               | The total is right and the split is an estimate: `splitEstimated` is true               |
| It does not, and there is no daily total                | `lowerBound` is true: the real amount is higher                                         |
| No tariff, price or Tempo colour for some of the energy | `energyEur` and `totalEur` are null. `pricedEnergyEur` and `unpricedWh` give the detail |

An estimated split keeps what the curve measured, and shares the rest as if power were steady over the day. `complete` is true when a finished period has all its days and prices. Today only counts once it has data.

The forecast replaces each remaining or incomplete day with the average of the same weekday over the last 28 days, at the tariff of that day. It needs 7 known days. It does not know future Tempo colours, so it assumes the recent mix: energy without a price of its own pays the recent average price of a kWh. An unusual day is one that is more than 3.5 robust standard deviations (median and MAD) away from the 28 days before it. A power warning starts at 90 % of the subscribed power.

## Tariffs

A tariff version applies from `valid_from` until the next one starts. A price change is a new version, and so is a change of subscribed power, since the subscription price depends on it. The subscription is spread over the days of each month.

- **Base**: one price.
- **HP/HC**: any number of off-peak ranges, to the minute, that may cross midnight. An interval that straddles the edge of a range is shared in proportion to its minutes.
- **Tempo**: off-peak from 22:00 to 06:00 for everyone, so `tariff_off_peak` is ignored. The night until 06:00 has the colour of the day before. An unknown colour gives no cost, instead of assuming blue.

Use `/app/settings` to add or correct a dated tariff, set weather coordinates and check sync status. The Access-only `PATCH /api/settings/dashboard` updates supplied fields only. After a tariff save the page calls `POST /api/settings/dashboard/refresh` in batches until all affected days are current. If interrupted, save the contract again to resume.

The dashboard exports CSV for inclusive Paris dates. `GET /api/readings?kind=days&from=YYYY-MM-DD&to=YYYY-MM-DD` returns up to 366 days with Wh, completeness and mean temperature. Use `kind=intervals` for up to seven days of UTC starts, minutes and Wh. The browser joins longer ranges and keeps repeated autumn hours distinct in CSV. The heatmap adds their energy in one cell. The year view reads daily data only.

### Incomplete data

Enedis often has daily totals without a load curve, partial days or gaps. The dashboard shows what is known and says what is not:

- One notice per page gives the days that are known, the date from which hourly detail exists and, when the collector knows it, why days are missing. It only announces more history while something is fetching it.
- Bars tell apart days with their detail, days with only a total, partial days and missing days. Hatching means no reading, never a low value.
- A day without a load curve shows the daily totals of its week. No total is ever split into hours, days or weeks.
- `≥` marks a minimum: some days or hours are missing. **Estimation** marks a cost or a peak and off-peak split computed from a daily total, assuming an even use through the day. A figure can be both.
- Uneven periods are compared on the days that are complete in both, or not at all.
- Navigation goes from the first to the last stored day, all datasets included.

`GET /api/availability` gives the same information as JSON: see [docs/api.md](docs/api.md#get-apiavailability).

## Instalments and true-up

Many suppliers charge fixed monthly instalments during a billing period, then send a true-up bill or a refund based on the actual consumption. The dashboard compares both, for any supplier: enter the plan in `/app/settings`, or [load it from a script](docs/api.md#loading-the-plan-from-a-script).

![Billing section with invented data](docs/screenshots/billing/billing-desktop.png)

**The plan.** It holds the start of the period, the true-up date, the instalments, the supplier's estimate in kWh for the whole period, and optionally the supplier's name, a warning threshold and a usage start date. There is one plan at a time.

- **The true-up date is not part of the period.** Its consumption belongs to the next one: a year that starts on 1 March ends with a true-up on 1 March, and its last day is the last of February. A period lasts at most 400 days.
- Instalments fall within the period, before the true-up date, at most one per day. The settings page generates N monthly ones from a first date: a 31st becomes the last day of shorter months.
- **An instalment without a paid flag counts as paid once its date has passed.** It is shown as assumed, apart from recorded payments. One marked as unpaid is left out of the amount paid, and out of the final balance once its date has passed. Today's instalment is still to come.

**The figures.** The balance is the projected cost of the period, minus the payments to date and every instalment still scheduled before the true-up. A positive balance is to pay, a negative one is a refund. The instalment that would avoid a true-up spreads what is left over the remaining instalments. The likely one for next year spreads the projected cost of the following year over as many instalments. The supplier's estimate is spread evenly over the days, so that consumption to date is compared with the same number of days. A warning appears when the amount to pay exceeds 2 monthly instalments, or the threshold you choose, because some suppliers then adjust instalments during the year.

**The estimate.** Everything projected is an estimate, with a range.

| Question              | Answer                                                                                                                                                                                                                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Past days             | Their known energy at the tariff and subscription of their date, as everywhere else. `≥` marks a minimum                                                                                                                                                                                                                    |
| Days to come          | With 15 known days in each of the last 12 months: the average of the same month, corrected by half of the gap between the last 8 weeks and the same ones a year earlier. Otherwise: the average of the last 28 days, 7 at least                                                                                             |
| Prices to come        | Tariffs already dated in settings, then the latest one. Peak, off-peak and Tempo colours follow the days the estimate rests on                                                                                                                                                                                              |
| Gaps and partial days | Filled in the projection only, from the same calendar month, and never below what was measured. A true zero stays zero                                                                                                                                                                                                      |
| A change of usage     | The home is judged from the date you choose, else from the last lasting change: a level that at least doubles for 21 known days, or halves for 42, and still holds. Spikes, gaps, holidays and seasons that come back are ignored. Older days then no longer count for the days to come, so they cannot lower the new level |
| Range                 | A rule of thumb, not a guarantee: 10 % around each estimated day with a full year, plus the correction above. From 10 % to 40 % with recent usage only, growing over the 6 months around today, because the other seasons are unknown                                                                                       |
| Not enough data       | No figure, and what is missing: readings, a tariff, a price or a Tempo colour                                                                                                                                                                                                                                               |

Billing data is private: it needs Cloudflare Access, no `read` token or MCP client sees it, and it is never logged. The public page does not use it.

## Database

One instance holds one meter. No table has a meter key, so a second meter's data would silently replace the first meter's rows for the same dates. The sync and the push endpoint therefore refuse any meter other than the first one that provided data.

| Table                                       | Content                                                                 |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `interval`                                  | Load curve in Wh, keyed on the UTC start of each interval               |
| `day`                                       | One row per Paris day: totals, peak and off-peak, base load, coverage   |
| `max_power`, `tempo`, `weather`             | One row per day                                                         |
| `tariff`, `tariff_price`, `tariff_off_peak` | Dated tariff versions, with any number of off-peak ranges to the minute |
| `sync_job`                                  | One row per dataset: status, last success, last error, Conso API ban    |
| `sync_job_day`                              | Last attempt to fetch each day of each dataset                          |
| `api_budget`                                | Outgoing calls per service and day                                      |
| `conso_call`                                | Each Conso API call of the Worker or the collector, and how it ended    |
| `conso_unavailable`                         | Ranges that Enedis explicitly refused                                   |
| `billing_plan`, `billing_instalment`        | The supplier's billing plan, one at a time, and its instalments         |
| `api_token`                                 | Revocable SHA-256 hashed Bearer tokens                                  |
| `settings`                                  | Key and value pairs                                                     |

`day` holds energy only, so a year reads about 365 rows and never `interval`. Prices and Tempo colours are applied when a view is read, and `cost_eur` stays empty: a corrected price or a late colour needs no rewrite. `ingest` marks the days whose intervals changed, then `refreshDays()` rolls up at most 10 of them. A change of off-peak hours also puts days out of date: until `refreshDays()` has caught up, their split is an estimate.

Migrations `0002` and `0003` only add tables, `0004` only adds columns to `day`, `0005` only adds tables and columns to `sync_job`, `0006` only adds tables and columns to `sync_job` and `sync_job_day`, and `0007` only adds tables and a column to `api_token`. After a rollback to an earlier version, revoke any `billing` token: that version would read it as a `push` one. An instance that ran version 1 keeps all its rows, and the version 1 Worker still runs on the new schema. The version 1 tables `daily`, `load_point` and `sync_state` are no longer used and will be dropped later. Their rows are not converted.

## Deployment

`npm run deploy` builds the app, applies pending D1 migrations and deploys the Worker. The Deploy to Cloudflare button runs the same script after creating the D1 database declared in `wrangler.jsonc`. The database id in that file is a placeholder.

Configure `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` for your Cloudflare Access application (the Deploy to Cloudflare button prompts for both). The button also asks for `CONSO_API_TOKEN` and `CONSO_PRM`. Leave them empty if [GitHub Actions collects the data](#daily-sync), which is recommended: only the Worker cron uses them. Deploying this version replaces the version 1 cron trigger.

### Continuous deployment from GitHub

To deploy your own instance on every push to `main` (pushes made in quick succession can share one deployment), add three repository secrets under **Settings → Secrets and variables → Actions**:

- `CLOUDFLARE_API_TOKEN`: a Cloudflare API token for your account with only **Workers Scripts → Edit** and **D1 → Edit**.
- `CLOUDFLARE_ACCOUNT_ID`: your Cloudflare account id.
- `D1_DATABASE_ID`: the id of your D1 database named `linkwatt`.

The workflow applies the D1 migrations and deploys the Worker, then the [public site](#public-site) if you opted in. It does not set Worker secrets and keeps the existing ones, as well as a custom domain attached in the Cloudflare dashboard. See [docs/deploy.md](docs/deploy.md).

### Letting Bearer clients through Access

An Access application on the whole hostname stops requests at Cloudflare's edge, so an MCP client or a collector that only sends `Authorization: Bearer lw_...` never reaches the Worker. In Zero Trust, add a second self-hosted application for the same hostname, limited to the paths `mcp`, `api/mcp` and `api/ingest`, with a **Bypass** policy that includes **Everyone**.

On those paths the Worker is then the only check: it still rejects any request without a valid token or Access JWT, but Access does not log bypassed requests. Keep `ACCESS_AUD` set to the AUD tag of the first application.

To keep Access in front of those paths instead, or to reach specific read-only `/api/*` paths from a script, give that second path-limited application a **Service Auth** policy with an Access [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) instead of Bypass, keeping `ACCESS_AUD` set to the first application's AUD. Limit its paths to the Bearer routes the client needs (never the whole hostname or Access-only routes such as `/api/tokens`, `/api/settings` or `/api/sync`). Never attach a **Service Auth** policy to the main application: Access would issue a service JWT with `ACCESS_AUD`, which the Worker accepts as a full Access session — letting a client that omits `Authorization: Bearer ...` call `POST /api/tokens` to mint `push` tokens and bypass Bearer scopes and revocation. With a separate path-limited application and separate AUD, the client sends `CF-Access-Client-Id` and `CF-Access-Client-Secret` alongside its Bearer token, and the Worker rejects the service JWT on its own.

## Privacy

The repository contains no PRM, token, address, tariff price or real consumption. Demo data and test data are invented.

## License

[MIT](LICENSE)
