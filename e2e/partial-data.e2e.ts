import { mkdirSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { NOW, storeCollector, storePartialHistory } from '../tests/partial-history'
import { migrate, startWorker } from '../tests/worker-env'

/*
 * The built dashboard on the real Worker and a real D1, filled with an invented incomplete history.
 * `SCREENSHOTS=folder` also writes the captures of the pull request.
 */
const folder = process.env.SCREENSHOTS

type Worker = Awaited<ReturnType<typeof startWorker>>
let partial: Worker
let blank: Worker
test.beforeAll(async () => {
  const options = { bindings: { DEV_AUTH_BYPASS: '1' }, now: NOW }
  ;[partial, blank] = await Promise.all([startWorker(options), startWorker(options)])
  await Promise.all([migrate(partial.db), migrate(blank.db)])
  await storePartialHistory(partial.db)
  await storeCollector(partial.db)
})
test.afterAll(async () => {
  await Promise.all([partial?.stop(), blank?.stop()])
})
test.use({ locale: 'fr-FR', timezoneId: 'Europe/Paris' })

async function open(page: Page, worker = partial) {
  await page.clock.setFixedTime(NOW)
  await page.route('**/api/**', async (route) => {
    const { pathname, search } = new URL(route.request().url())
    const response = await worker.mf.dispatchFetch('http://localhost' + pathname + search)
    await route.fulfill({
      status: response.status,
      contentType: 'application/json',
      body: await response.text(),
    })
  })
  await page.goto('/app.html')
  await expect(page.locator('main .card').first()).toBeVisible()
}
const view = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
/** Picks a date as the native calendar would. Its field is there, but not for the pointer. */
const pick = (page: Page, date: string) => page.locator('.picker input[type=date]').fill(date)
const notice = (page: Page) => page.locator('.notice')

/** Waits for every card, checks that nothing overflows, and saves the page when asked to. */
async function check(page: Page, name: string) {
  await expect(page.getByText('Chargement…')).toHaveCount(0)
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0)
  if (!folder) return
  mkdirSync(folder, { recursive: true })
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: `${folder}/${name}.png`, fullPage: true })
}
const metric = (page: Page, name: string) => page.locator('.metric.' + name)
const slots = (page: Page, status: string) => page.locator(`.slot[data-status=${status}]`)

for (const [device, viewport] of Object.entries({
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 },
})) {
  test.describe(device, () => {
    test.use({ viewport })

    test('day with only a daily total', async ({ page }) => {
      await open(page)
      await pick(page, '2026-03-18')
      await view(page, 'Jour')
      await expect(notice(page)).toContainText('Détail horaire indisponible avant le 14 avril 2026.')
      await expect(page.locator('.slot.current')).toHaveCount(1)
      await expect(slots(page, 'total')).toHaveCount(7)
      await expect(metric(page, 'euro')).toContainText('Estimation')
      await check(page, `day-total-only-${device}`)
    })

    test('mixed month, in energy and in cost', async ({ page }) => {
      await open(page)
      await pick(page, '2026-04-20')
      await expect(notice(page)).toContainText('Données disponibles pour 27 jours sur 30')
      for (const [unit, name] of [
        ['kWh', 'month-mixed'],
        ['€', 'month-mixed-cost'],
      ]) {
        await view(page, unit)
        await expect(slots(page, 'full')).toHaveCount(16)
        await expect(slots(page, 'total')).toHaveCount(10)
        await expect(slots(page, 'partial')).toHaveCount(1)
        await expect(slots(page, 'missing')).toHaveCount(3)
        await check(page, `${name}-${device}`)
      }
    })

    test('year with gaps, and history on its way', async ({ page }) => {
      await open(page)
      await view(page, 'Année')
      await pick(page, '2025-11-20')
      await expect(slots(page, 'missing')).toHaveCount(9)
      await expect(slots(page, 'partial')).toHaveCount(2)
      await expect(notice(page)).toContainText('Historique en cours de récupération : consommation')
      await expect(page.getByRole('button', { name: 'Période précédente' })).toBeDisabled()
      await check(page, `year-gaps-${device}`)
    })

    test('partial days, with and without a daily total', async ({ page }) => {
      await open(page)
      await view(page, 'Jour')
      await pick(page, '2026-05-07')
      await expect(notice(page)).toContainText('Courbe de charge disponible pour 18 h sur 24 h.')
      await expect(page.locator('.gap')).toHaveCount(1)
      await expect(metric(page, 'bolt')).not.toContainText('≥')
      await check(page, `day-partial-${device}`)
      await pick(page, '2026-04-22')
      await expect(notice(page)).toContainText('Courbe de charge disponible pour 14 h sur 24 h.')
      await expect(metric(page, 'bolt')).toContainText('≥')
      await check(page, `day-partial-minimum-${device}`)
    })

    test('empty week and empty instance', async ({ page }) => {
      await open(page)
      await pick(page, '2025-12-17')
      await view(page, 'Semaine')
      await expect(page.locator('.empty')).toContainText('Décembre 2025 contient des données')
      await check(page, `week-empty-${device}`)
      await page.getByRole('button', { name: /^Voir le mois/ }).click()
      await expect(slots(page, 'missing')).toHaveCount(12)
      await page.unrouteAll({ behavior: 'wait' })
      await open(page, blank)
      await expect(page.locator('.empty')).toContainText('Aucune donnée pour le moment')
      await check(page, `instance-empty-${device}`)
    })

    test('month without highest power', async ({ page }) => {
      await open(page)
      await pick(page, '2026-03-18')
      await expect(metric(page, 'peak')).toContainText('Aucun relevé de puissance')
      await expect(metric(page, 'bolt')).toContainText('kWh')
      await check(page, `month-no-power-${device}`)
    })

    test('backfill in progress', async ({ page }) => {
      await open(page)
      await pick(page, '2025-10-18')
      await expect(notice(page)).toContainText('Historique en cours de récupération')
      await expect(metric(page, 'euro')).toContainText('Aucun tarif avant le 1 novembre 2025')
      await check(page, `month-backfill-${device}`)
    })
  })
}

test('unpriced hatching differs from missing hatching in light and dark mode', async ({ page }) => {
  await open(page)
  await view(page, 'Année')
  await pick(page, '2025-11-20')
  await view(page, '€')
  await expect(slots(page, 'unpriced')).toHaveCount(1)
  await expect(slots(page, 'missing')).toHaveCount(9)

  const backgrounds = () =>
    page.evaluate(() => {
      const bg = (sel: string) => getComputedStyle(document.querySelector(sel)!).backgroundImage
      return {
        missingSlot: bg('.slot.is-missing'),
        unpricedSlot: bg('.slot.is-unpriced'),
        missingSwatch: bg('.swatch.is-missing'),
        unpricedSwatch: bg('.swatch.is-unpriced'),
      }
    })

  const light = await backgrounds()
  expect(light.unpricedSlot).toBe(light.unpricedSwatch)
  expect(light.unpricedSlot).not.toBe(light.missingSlot)
  expect(light.unpricedSwatch).not.toBe(light.missingSwatch)

  await page.getByRole('button', { name: 'Mode sombre' }).click()
  const dark = await backgrounds()
  expect(dark.unpricedSlot).toBe(dark.unpricedSwatch)
  expect(dark.unpricedSlot).not.toBe(dark.missingSlot)
  expect(dark.unpricedSwatch).not.toBe(dark.missingSwatch)
  expect(dark.unpricedSlot).not.toBe(light.unpricedSlot)
})
