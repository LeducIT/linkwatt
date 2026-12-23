# Linkwatt

Self-hostable dashboard for French Linky smart-meter electricity consumption. One Cloudflare Worker, one D1 database, and a daily sync. Free-tier friendly.

Linkwatt reads consumption through the free open-source [Conso API](https://conso.boris.sh/) gateway (Enedis Token V3 + Mesure synchrone v2). The public site can run in demo mode with generated data. A private instance stores the meter history in D1, including days that later fall outside Enedis retention.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/LeducIT/linkwatt)

## Features

- Day, week, month and year views with the load curve
- Hour-by-day heatmap
- Hourly and 30-minute steps, detected from the meter payload
- Peak / off-peak split, with configurable off-peak hours
- Tempo prices and day colours
- Estimated cost, including subscription, and end-of-month projection
- Night baseload, daily max power versus subscribed power
- Outside-temperature correlation via Open-Meteo
- Previous-period comparison, unusual days, simple recommendations
- CSV export
- Read-only JSON API and a small MCP endpoint
- Public landing page and fake demo; password-protected personal dashboard

## Data source

Conso API migrated in 2026. Linkwatt calls the current endpoints:

```http
GET https://conso.boris.sh/api/consommation_quotidienne?pointId=PRM&dateDebut=YYYY-MM-DD&dateFin=YYYY-MM-DD
Authorization: Bearer TOKEN
```

| Data | Type | Notes |
| --- | --- | --- |
| Daily consumption | `consommation_quotidienne` | Wh, history about 36 months |
| Load curve | `courbe_de_charge_consommation` | Average power in W, max 7 days per call, history about 24 months |
| Daily max power | `puissance_conso_max_quotidienne` | VA, with the timestamp of the peak |

`dateDebut` is inclusive and `dateFin` is exclusive. The PRM is 14 digits. Data for a day usually arrives the next morning, often around 08:00 Europe/Paris, sometimes a day later. Linkwatt re-fetches the last 8 days on each sync so late publications and corrections are stored.

The load curve step depends on the meter and the Enedis collection setting. Some meters publish hourly points (`PT60M`), others 30-minute points (`PT30M`). Linkwatt reads the step from each point and falls back to the spacing between timestamps.

Conso API does not currently expose contract information. Subscribed power, tariff and prices are entered in the setup screen.

Hourly or half-hourly collection must be enabled in the Enedis customer space, otherwise the load curve is empty. Daily totals can still be stored.

## Deploy

The Deploy to Cloudflare button clones this repository, provisions the D1 database declared in `wrangler.jsonc`, and asks for the secrets listed in `.dev.vars.example`.

1. Click the button and sign in to Cloudflare.
2. Set `ACCESS_PASSWORD`. This unlocks the private dashboard and the JSON API.
3. After the first deploy, open `/setup` and enter the Conso API token, the PRM, the tariff, prices, subscribed power, off-peak hours, and an optional weather location (latitude / longitude).
4. Use **Synchroniser** once to import recent days. The daily cron then keeps history up to date and backfills older windows.

The button can create D1 and collect `ACCESS_PASSWORD`. The Conso token and PRM are intentionally entered in the app, not committed and not required at deploy time.

If the button cannot set a secret, add it afterwards:

```bash
npx wrangler secret put ACCESS_PASSWORD
```

Optional secrets, if you prefer not to store them in D1:

```bash
npx wrangler secret put CONSO_TOKEN
npx wrangler secret put PRM
```

D1 migrations run from the `deploy` script:

```bash
npm run db:migrate:remote
npx wrangler deploy
```

### Cron

Cloudflare cron triggers are UTC. Linkwatt schedules `17 * * * *` and runs the sync only when that tick falls in the 09:00 hour in Europe/Paris. The job re-fetches recent days, then pulls one older window so the local history grows past Enedis retention.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars
# edit ACCESS_PASSWORD in .dev.vars
npm run db:migrate:local
npm run dev
```

- `/` landing page
- `/demo` public demo with generated data
- `/login` then `/app` private dashboard
- `/setup` first-run configuration

```bash
npm test
npm run typecheck
```

## API

All personal routes require the session cookie or `Authorization: Bearer <ACCESS_PASSWORD>`.

| Route | Purpose |
| --- | --- |
| `GET /api/demo/dashboard` | Fake demo payload |
| `GET /api/dashboard?view=day\|week\|month\|year&date=YYYY-MM-DD` | Aggregated dashboard |
| `GET /api/daily?from=&to=` | Stored daily Wh |
| `GET /api/load-curve?from=&to=` | Stored load curve |
| `GET /api/export.csv?from=&to=` | CSV export |
| `POST /api/sync` | Fetch recent days |
| `POST /api/sync?mode=backfill` | Fetch one older window |
| `POST /mcp` | JSON-RPC tools `linkwatt_daily`, `linkwatt_load_curve`, `linkwatt_status` |

## Privacy

The repository contains no PRM, token, address, tariff, or real consumption sample. Demo figures are generated. Weather uses coordinates entered by the operator.

## Limits

- Workers Free allows about 10 ms CPU per request. A large first paint of a year view can be tight; the daily sync stays within a small number of Conso API calls.
- Load-curve history from Enedis is shorter than daily history, and each call covers at most 7 days.
- Contract data is not available from Conso API after the 2026 migration.
- Tempo colours come from the public api-couleur-tempo.fr service.

## Français

Linkwatt est un tableau de bord Linky auto-hébergé. La page d’accueil et `/demo` sont publiques. Le tableau réel est protégé par mot de passe. Le jeton Conso API, le PRM, le tarif et les prix se saisissent dans `/setup` ou en secrets Cloudflare. Le bouton Deploy to Cloudflare provisionne le Worker et la base D1.

## License

MIT
