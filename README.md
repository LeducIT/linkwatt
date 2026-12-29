# Linkwatt

Self-hostable dashboard for French Linky smart-meter electricity consumption. One Cloudflare Worker and one D1 database, designed for the free tier.

> **Rewrite in progress.** This branch holds the public site, foundation and authentication layer of version 2, including the toolchain, database schema, ingest layer, Cloudflare Access JWT verification, revocable API tokens and tests. The public page at `/` uses fictional data and makes no external requests. The private dashboard, sync and full demo are still in development.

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
```

GitHub Actions runs these four commands on every pull request. The tests run the Worker on workerd with a real local D1, through Miniflare. They never reach the network.

| Path                 | Content                                                                     |
| -------------------- | --------------------------------------------------------------------------- |
| `src/domain/`        | Pure code: Enedis parsing, Paris time, intervals, tariff helpers, demo data |
| `src/worker/`        | Hono app                                                                    |
| `src/worker/auth/`   | Cloudflare Access JWT verification, revocable Bearer tokens, route policy   |
| `src/worker/ingest/` | Data sources and storage                                                    |
| `src/ui/`            | React app, built by Vite into `dist/client`                                 |
| `migrations/`        | D1 schema                                                                   |

## Public site

Wrangler serves the Vite build at `/`. The page starts in French and follows the system color scheme on load. The language and theme buttons switch the current view without storing preferences. The preview uses only invented examples in `src/ui/Preview.tsx`. It reads neither D1 nor the API. The Manrope font is served locally under the [SIL Open Font License](public/manrope-license.txt).

The page is public at the Worker. A hostname-wide Cloudflare Access application can still require sign-in before requests reach it. The Deploy button targets the repository’s default branch, which can differ from this development version.

View the default French page on desktop ([light](docs/screenshots/desktop-light.png), [dark](docs/screenshots/desktop-dark.png)) or mobile ([light](docs/screenshots/mobile-light.png), [dark](docs/screenshots/mobile-dark.png)).

## Authentication

Linkwatt fails closed on every protected route when authentication is missing, invalid or misconfigured:

- **Public routes**: `/`, `/demo/*`, `/api/health`, `/api/demo/*`.
- **Cloudflare Access** (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie): verified with Web Crypto (`RS256`) against `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` (cached for 5 minutes, refreshed on an unknown `kid` at most every 30 seconds, abandoned after 5 seconds if the endpoint does not answer), validating signature, `aud`, `iss`, `exp` and `nbf`. Required for settings, sync, token management (`/api/tokens`) and write routes.
- **API / MCP Bearer tokens** (`Authorization: Bearer lw_...`): SHA-256 hashed in D1 (`api_token`, never stored in plaintext) and verified in constant time. `read` tokens access read-only `/api/*` and `/mcp` routes; `push` tokens are scoped to `POST /api/ingest/*`.
- **Local dev bypass**: setting `DEV_AUTH_BYPASS=1` in `.dev.vars` bypasses Cloudflare Access only on loopback requests (`localhost`, `127.0.0.1`, `::1`) and only when `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are unset.

## Data source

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

| Source                       | Reads                                      |
| ---------------------------- | ------------------------------------------ |
| `consoSource(request)`       | One call from the Worker to Conso API      |
| `bundleSource('file', body)` | A file provided by the user                |
| `bundleSource('push', body)` | A request from a collector running at home |

A bundle holds raw Conso API responses keyed by dataset:

```json
{ "daily": { "grandeur": [] }, "load_curve": { "grandeur": [] }, "max_power": { "grandeur": [] } }
```

One `file` or `push` request holds at most 200 points (`MAX_BUNDLE_POINTS`), all datasets and null readings included, to fit the 10 ms of CPU of a Workers Free request. That is 4 days of half-hourly load curve, so even one 7-day Conso API response (up to 338 points) is too large. A longer history is split by `chunkBundle()` before it is sent. It runs where the history is (command line, browser or home collector), never in the Worker. The limit rests on local measurements and still has to be confirmed on a deployed Worker.

No route calls `ingest` yet. The routes that accept data come back in a later pull request.

## Database

One instance holds one meter. No table has a meter key and `ingest` receives no meter identity, so importing a second meter's data silently replaces the first meter's rows for the same dates. The routes that accept data will have to check which meter it comes from.

| Table                                       | Content                                                                     |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| `interval`                                  | Load curve in Wh, keyed on the UTC start of each interval                   |
| `day`                                       | One row per Paris day: totals, peak and off-peak, cost, base load, coverage |
| `max_power`, `tempo`, `weather`             | One row per day                                                             |
| `tariff`, `tariff_price`, `tariff_off_peak` | Dated tariff versions, with any number of off-peak ranges to the minute     |
| `sync_job`                                  | One row per dataset: status, last success, last error, backfill position    |
| `api_token`                                 | Revocable SHA-256 hashed Bearer tokens (`read` and `push` scopes)           |
| `settings`                                  | Key and value pairs                                                         |

Migrations `0002` and `0003` only add tables. An instance that ran version 1 keeps all its rows, and the version 1 Worker still runs on the new schema. The version 1 tables `daily`, `load_point` and `sync_state` are no longer used and will be dropped later. Their rows are not converted.

## Deployment

`npm run deploy` builds the app, applies pending D1 migrations and deploys the Worker. The Deploy to Cloudflare button runs the same script after creating the D1 database declared in `wrangler.jsonc`. The database id in that file is a placeholder.

Configure `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` for your Cloudflare Access application (the Deploy to Cloudflare button prompts for both). Deploying this version also removes the version 1 cron trigger.

### Letting Bearer clients through Access

An Access application on the whole hostname stops requests at Cloudflare's edge, so an MCP client or a home collector that only sends `Authorization: Bearer lw_...` never reaches the Worker. In Zero Trust, add a second self-hosted application for the same hostname, limited to the paths `mcp`, `api/mcp` and `api/ingest`, with a **Bypass** policy that includes **Everyone**.

On those paths the Worker is then the only check: it still rejects any request without a valid token or Access JWT, but Access does not log bypassed requests. Keep `ACCESS_AUD` set to the AUD tag of the first application.

To keep Access in front of those paths instead, or to reach specific read-only `/api/*` paths from a script, give that second path-limited application a **Service Auth** policy with an Access [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) instead of Bypass, keeping `ACCESS_AUD` set to the first application's AUD. Limit its paths to the Bearer routes the client needs (never the whole hostname or Access-only routes such as `/api/tokens`, `/api/settings` or `/api/sync`). Never attach a **Service Auth** policy to the main application: Access would issue a service JWT with `ACCESS_AUD`, which the Worker accepts as a full Access session — letting a client that omits `Authorization: Bearer ...` call `POST /api/tokens` to mint `push` tokens and bypass Bearer scopes and revocation. With a separate path-limited application and separate AUD, the client sends `CF-Access-Client-Id` and `CF-Access-Client-Secret` alongside its Bearer token, and the Worker rejects the service JWT on its own.

## Privacy

The repository contains no PRM, token, address, tariff price or real consumption. Demo data and test data are invented.

## License

[MIT](LICENSE)
