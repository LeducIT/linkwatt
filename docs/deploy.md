# Deployment

## Continuous deployment from GitHub

[`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) deploys your instance on every push to `main`. You can also start it from the **Actions** tab with **Run workflow** on `main`; a run from another branch is skipped. It builds the app, applies the pending D1 migrations, then runs `wrangler deploy`. Deployments never overlap, and nothing is deployed if a migration fails. If several pushes arrive while a deployment is running, GitHub only keeps the latest one waiting, which includes the earlier changes.

### Repository secrets

Add these in your repository under **Settings → Secrets and variables → Actions**, or with `gh secret set NAME`. A run without one of them fails at its first step.

| Secret                  | Value                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `CLOUDFLARE_API_TOKEN`  | A [Cloudflare API token](https://dash.cloudflare.com/profile/api-tokens) limited to your account |
| `CLOUDFLARE_ACCOUNT_ID` | The id of your Cloudflare account, shown by `npx wrangler whoami`                                |
| `D1_DATABASE_ID`        | The id of your D1 database, shown by `npx wrangler d1 list`                                      |

### API token

Create the token with **Create Token → Create Custom Token** and give it two permissions only:

| Permission                           | Used to                 |
| ------------------------------------ | ----------------------- |
| **Account → Workers Scripts → Edit** | deploy the Worker       |
| **Account → D1 → Edit**              | apply the D1 migrations |

Under **Account Resources**, include your account only. The token needs no zone permission. Wrangler gets the account id from `CLOUDFLARE_ACCOUNT_ID`, so it should not need **Account Settings → Read**: add it only if a run fails with an authentication error that asks for it.

Do not use the **Edit Cloudflare Workers** template as it is. It also grants write access to KV, R2 and Workers Routes, which this Worker does not use. If you start from it, remove every other permission and add D1.

### The database

The database must be named `linkwatt`. If you do not have one yet, create it with `npx wrangler d1 create linkwatt`. The workflow writes its id into `wrangler.jsonc` on the CI runner only. Keep the placeholder in the committed file.

### Logs

Wrangler prints the account id and the database id, so the workflow passes its output through [`scripts/redact.mjs`](../scripts/redact.mjs), which replaces them, and any email address, with `***`. After an authentication error, Wrangler also reports the accounts behind the token, with their names, ids and your roles: the filter hides everything from that report on. The API error above it stays, and the step still fails. To read the report, run `npx wrangler whoami` on your machine. The log still shows the address of your Worker, including your `workers.dev` subdomain.

### What a deployment keeps

- **Worker secrets** (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `CONSO_API_TOKEN`, `CONSO_PRM`, `WEATHER_LAT`, `WEATHER_LON`): the workflow never sets them, and `wrangler deploy` keeps them. Set each one once with `npx wrangler secret put NAME`. `CONSO_API_TOKEN` and `CONSO_PRM` are only for the Worker's own calls to Conso API: leave them out if [GitHub Actions collects the data](../README.md#daily-sync).
- **Plain variables** added in the Cloudflare dashboard are **not** kept. Use secrets instead.
- **Custom domain:** attach it in the Cloudflare dashboard, under the Worker's **Settings → Domains & Routes**. `wrangler.jsonc` has no `routes` key, so a deployment leaves the domain attached. Do not add one for your own domain.

`wrangler.jsonc` wins over the dashboard for everything else it declares. In particular, each deployment enables the `workers.dev` address and the preview URLs again. The Worker still checks Access on its protected routes there.

### One deployment system

If Cloudflare already deploys your copy of the repository (Workers Builds, which the Deploy to Cloudflare button sets up), you do not need this workflow. Disable it in the **Actions** tab, or disconnect the build in Cloudflare.
