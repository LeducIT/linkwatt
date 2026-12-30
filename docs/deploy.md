# Deployment

## Continuous deployment from GitHub

[`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) deploys your instance on every push to `main`. You can also start it from the **Actions** tab with **Run workflow** on `main`; a run from another branch is skipped. It builds the app, applies the pending D1 migrations, then runs `wrangler deploy`. Deployments never overlap, and nothing is deployed if a migration fails.

### Repository secrets

Add these in your repository under **Settings → Secrets and variables → Actions**, or with `gh secret set NAME`. A run without one of them fails at its first step.

| Secret                  | Value                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `CLOUDFLARE_API_TOKEN`  | A [Cloudflare API token](https://dash.cloudflare.com/profile/api-tokens) limited to your account |
| `CLOUDFLARE_ACCOUNT_ID` | The id of your Cloudflare account, shown by `npx wrangler whoami`                                |
| `D1_DATABASE_ID`        | The id of your D1 database, shown by `npx wrangler d1 list`                                      |

To create the token, start from the **Edit Cloudflare Workers** template and add the **Account → D1 → Edit** permission.

The database must be named `linkwatt`. If you do not have one yet, create it with `npx wrangler d1 create linkwatt`. The workflow writes its id into `wrangler.jsonc` on the CI runner only. Keep the placeholder in the committed file.

### What a deployment keeps

- **Worker secrets** (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `CONSO_API_TOKEN`, `CONSO_PRM`, `WEATHER_LAT`, `WEATHER_LON`): the workflow never sets them, and `wrangler deploy` keeps them. Set each one once with `npx wrangler secret put NAME`.
- **Plain variables** added in the Cloudflare dashboard are **not** kept. Use secrets instead.
- **Custom domain:** attach it in the Cloudflare dashboard, under the Worker's **Settings → Domains & Routes**. `wrangler.jsonc` has no `routes` key, so a deployment leaves the domain attached. Do not add one for your own domain.

`wrangler.jsonc` wins over the dashboard for everything else it declares. In particular, each deployment enables the `workers.dev` address and the preview URLs again. The Worker still checks Access on its protected routes there.

### One deployment system

If Cloudflare already deploys your copy of the repository (Workers Builds, which the Deploy to Cloudflare button sets up), you do not need this workflow. Disable it in the **Actions** tab, or disconnect the build in Cloudflare.
