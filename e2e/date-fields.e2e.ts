import { expect, test, type Locator, type Page } from '@playwright/test'
import type { DashboardSettings } from '../src/domain/dashboard'

const settings: DashboardSettings = {
  weather: { latitude: null, longitude: null },
  tariffs: [
    {
      validFrom: '2026-02-01',
      kind: 'hphc',
      prices: { hp: 0.21, hc: 0.16 },
      offPeak: [{ start: 1320, end: 360 }],
      subscribedKva: 6,
      subscriptionEurMonth: 15,
    },
  ],
  jobs: [],
}

// The conditions that showed the locale bug.
test.use({ locale: 'en-US', timezoneId: 'America/New_York' })

async function openSettings(page: Page, fontSize: number) {
  // The browser's own default text size. The dashboard root is 87.5% of it, while inputs stay at
  // 16px below 520px, so a rem breakpoint moves away from the space a date really needs.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Page.enable')
  await cdp.send('Page.setFontSizes', { fontSizes: { standard: fontSize, fixed: fontSize } })
  await page.route('**/api/**', (route) => route.fulfill({ json: settings }))
  // The Worker serves app.html for these paths; `vite preview` does not.
  await page.route('**/app/settings', async (route) =>
    route.fulfill({
      response: await route.fetch({ url: new URL('/app.html', route.request().url()).href }),
    }),
  )
  await page.goto('/app/settings')
  await expect(page.locator('html')).toHaveCSS('font-size', `${fontSize * 0.875}px`)
}

async function expectWholeDate(field: Locator) {
  await field.fill('28/12/2026')
  await field.blur()
  await field.page().evaluate(() => document.fonts.ready)
  const size = await field.evaluate((input: HTMLInputElement) => {
    const own = input.closest('.field')!
    return {
      scroll: input.scrollWidth,
      client: input.clientWidth,
      field: own.getBoundingClientRect().width,
      row: own.parentElement!.getBoundingClientRect().width,
    }
  })
  expect(size.scroll, 'the year is clipped').toBeLessThanOrEqual(size.client)
  expect(size.field, 'the date field does not take a full row').toBeCloseTo(size.row, 0)
}

// 13px is below Chrome's 16px default and is what exposed the clipping.
for (const fontSize of [13, 16]) {
  for (const width of [360, 412, 470, 519]) {
    test.describe(`${width}px wide, ${fontSize}px default text`, () => {
      test.use({ viewport: { width, height: 900 } })

      test('shows the whole date of a new tariff version', async ({ page }) => {
        await openSettings(page, fontSize)
        await page.getByLabel('Version tarifaire').selectOption('')
        await expectWholeDate(page.getByRole('textbox', { name: 'Date d’effet' }))
      })

      test('shows both dates of the CSV export', async ({ page }) => {
        await openSettings(page, fontSize)
        await page.getByRole('button', { name: 'Exporter en CSV' }).click()
        const dialog = page.getByRole('dialog')
        for (const label of ['Du', 'Au']) {
          await expectWholeDate(dialog.getByRole('textbox', { name: label, exact: true }))
        }
      })
    })
  }
}
