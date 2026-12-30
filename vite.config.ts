import { defineConfig } from 'vite'

// `--mode site` builds the public page alone, for wrangler.site.jsonc: no dashboard.
export default defineConfig(({ mode }) => ({
  build:
    mode === 'site'
      ? { outDir: 'dist/site', rolldownOptions: { input: ['index.html'] } }
      : { outDir: 'dist/client', rolldownOptions: { input: ['index.html', 'app.html'] } },
}))
