import { mkdirSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { NOW, plan, recentHome, seasonalHome, storeHome } from '../tests/billing-home'
import { migrate, startWorker } from '../tests/worker-env'

/*
 * The built billing section and its settings on the real Worker and a real D1, with invented homes.
 * `SCREENSHOTS=folder` also writes the captures of the pull request.
 */
const folder = process.env.SCREENSHOTS

type Worker = Awaited<ReturnType<typeof startWorker>>
let seasonal: Worker
let recent: Worker
let blank: Worker
const put = (worker: Worker, body: object) =>
  worker.mf.dispatchFetch('http://localhost/api/settings/billing', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
test.beforeAll(async () => {
  const options = { bindings: { DEV_AUTH_BYPASS: '1' }, now: NOW }
  ;[seasonal, recent, blank] = await Promise.all([1, 2, 3].map(() => startWorker(options)))
  await Promise.all([seasonal, recent, blank].map(({ db }) => migrate(db)))
  await storeHome(seasonal.db, seasonalHome)
  await storeHome(recent.db, recentHome)
  await storeHome(blank.db, seasonalHome)
  await put(seasonal, plan)
  await put(recent, {
    ...plan,
    estimatedKwh: 2400,
    instalments: plan.instalments.map((row) => ({ ...row, amountEur: 30 })),
  })
})
test.afterAll(async () => {
  await Promise.all([seasonal, recent, blank].map((worker) => worker?.stop()))
})
test.use({ locale: 'fr-FR', timezoneId: 'Europe/Paris' })

async function open(page: Page, worker: Worker, path = '/app.html') {
  await page.clock.setFixedTime(NOW)
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    const { pathname, search } = new URL(request.url())
    const response = await worker.mf.dispatchFetch('http://localhost' + pathname + search, {
      method: request.method(),
      headers: { 'Content-Type': 'application/json' },
      body: request.postData() ?? undefined,
    })
    await route.fulfill({
      status: response.status,
      contentType: 'application/json',
      body: await response.text(),
    })
  })
  // The preview server only knows files: the settings are the same page at another address.
  await page.route('**/app/settings', (route) =>
    route.continue({ url: route.request().url().replace('/app/settings', '/app.html') }),
  )
  await page.goto(path)
}

async function check(page: Page, name: string, target: string) {
  await expect(page.getByText('Chargement…')).toHaveCount(0)
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow, 'the page scrolls sideways').toBeLessThanOrEqual(0)
  if (!folder) return
  mkdirSync(folder, { recursive: true })
  await page.evaluate(() => document.fonts.ready)
  await page.locator(target).screenshot({ path: `${folder}/${name}.png` })
}

for (const [device, viewport] of Object.entries({
  desktop: { width: 1280, height: 900 },
  mobile: { width: 390, height: 844 },
})) {
  test.describe(device, () => {
    test.use({ viewport })
    const billing = (page: Page) => page.locator('.billing')

    test('billing section with a full year of history', async ({ page }) => {
      await open(page, seasonal)
      await expect(billing(page)).toContainText('Du 1 octobre 2025 au 30 septembre 2026')
      await expect(billing(page)).toContainText('les saisons sont prises en compte')
      await expect(billing(page)).toContainText('5 juin 2026')
      await expect(billing(page)).not.toContainText('Historique limité')
      await check(page, `billing-${device}`, '.billing')
      await page.getByText('Voir le tableau').click()
      await expect(billing(page).locator('tbody tr')).toHaveCount(13)
      const slider = billing(page).getByRole('slider')
      await slider.focus()
      await page.keyboard.press('End')
      await expect(slider).toHaveAttribute('aria-valuetext', /30 septembre 2026\nCoût estimé : /)
      await check(page, `billing-table-${device}`, '.billing')
    })

    test('limited history after moving in', async ({ page }) => {
      await open(page, recent)
      await expect(billing(page)).toContainText('Historique limité : estimation prudente')
      await expect(billing(page)).toContainText('depuis le 14 février 2026')
      await expect(billing(page)).toContainText('Vos mensualités pourraient changer')
      await check(page, `billing-limited-${device}`, '.billing')
    })

    test('empty state, then the settings editor', async ({ page }) => {
      await put(blank, plan)
      await blank.mf.dispatchFetch('http://localhost/api/settings/billing', { method: 'DELETE' })
      await open(page, blank)
      await expect(billing(page)).toContainText('Vos mensualités suffiront-elles ?')
      await check(page, `billing-empty-${device}`, '.billing')
      await page.getByRole('link', { name: 'Configurer le plan de facturation' }).click()

      const form = page.locator('#billing')
      await form.getByLabel('Fournisseur (facultatif)').fill('Énergie Fictive')
      await form.getByLabel(/^Estimation du fournisseur/).fill('5200')
      await form.getByLabel('Début de la période', { exact: true }).fill('01/10/2025')
      await form.getByLabel('Date de régularisation', { exact: true }).fill('01/10/2026')
      await form.getByLabel('Première échéance', { exact: true }).fill('31/10/2025')
      await form.getByLabel('Montant de l’échéance').fill('92')
      await form.getByRole('button', { name: 'Générer les échéances' }).click()
      await expect(form.locator('.instalment')).toHaveCount(11)
      await expect(form.getByLabel('Date 5', { exact: true })).toHaveValue('28/02/2026')
      await form.getByLabel('Paiement').first().selectOption('Payée')
      await form.getByLabel('Paiement').nth(1).selectOption('Impayée')
      await form.getByLabel('Montant (€)').nth(2).fill('80.5')
      await form.getByRole('button', { name: 'Enregistrer le plan de facturation' }).click()
      await expect(form.getByRole('status')).toHaveText('Plan de facturation enregistré.')
      await check(page, `billing-settings-${device}`, '#billing')

      await page.getByRole('link', { name: 'Vue d’ensemble' }).click()
      await page.goto('/app.html')
      await expect(billing(page)).toContainText('Marqué impayé, non compté')
    })
  })
}

test('billing settings layout, spacing and generator isolation', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 900 })
  await open(page, seasonal, '/app/settings')
  const billing = page.locator('#billing')
  await expect(billing.getByRole('button', { name: 'Supprimer le plan' })).toBeVisible()

  // With empty status, Save and Delete (and its confirmation row) keep at least 8px vertical gap.
  const saveBtn = billing.getByRole('button', { name: 'Enregistrer le plan de facturation' })
  const deleteBtn = billing.getByRole('button', { name: 'Supprimer le plan' })
  const saveBox = (await saveBtn.boundingBox())!
  const deleteBox = (await deleteBtn.boundingBox())!
  expect(deleteBox.y - (saveBox.y + saveBox.height)).toBeGreaterThanOrEqual(8)

  await deleteBtn.click()
  const saveBoxAfter = (await saveBtn.boundingBox())!
  const confirmRow = billing.locator('form > .row')
  const confirmBox = (await confirmRow.boundingBox())!
  expect(confirmBox.y - (saveBoxAfter.y + saveBoxAfter.height)).toBeGreaterThanOrEqual(8)
  await billing.getByRole('button', { name: 'Annuler' }).click()

  // Small text (13px browser default) and large text (24px) never overflow or clip date/instalment inputs.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Page.enable')
  const checkLayout = async (label: string, widths: number[], stackedBelow?: number) => {
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 })
      await page.evaluate(() => document.fonts.ready)
      const result = await page.evaluate(
        (mustStack) => {
          const clipped = [
            ...document.querySelectorAll<HTMLInputElement>(
              '#billing .date-input input[type="text"], #billing .instalment input:not([type="date"])',
            ),
          ]
            .filter((input) => input.scrollWidth > input.clientWidth)
            .map((input) => ({
              label: input.labels?.[0]?.textContent?.trim() ?? input.name,
              value: input.value,
              clientWidth: input.clientWidth,
              scrollWidth: input.scrollWidth,
            }))
          const row = document.querySelector('#billing .instalment')!
          const dateField = row.querySelector('.field')!
          const stacked =
            Math.abs(dateField.getBoundingClientRect().width - row.getBoundingClientRect().width) <= 1
          return {
            doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            card:
              document.querySelector('#billing')!.scrollWidth -
              document.querySelector('#billing')!.clientWidth,
            clipped,
            stackedOk: !mustStack || stacked,
          }
        },
        stackedBelow !== undefined && width < stackedBelow,
      )
      expect(result, `layout issue at ${width}px with ${label}`).toEqual({
        doc: 0,
        card: 0,
        clipped: [],
        stackedOk: true,
      })
    }
  }

  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 13, fixed: 13 } })
  await expect(page.locator('html')).toHaveCSS('font-size', '11.375px')
  await checkLayout('13px default text', [360, 470, 519, 520, 640, 1280], 520)

  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 16, fixed: 16 } })
  await expect(page.locator('html')).toHaveCSS('font-size', '14px')
  await checkLayout('16px default text', [360, 470, 519, 640, 1280], 520)

  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 24, fixed: 24 } })
  await expect(page.locator('html')).toHaveCSS('font-size', '21px')
  await checkLayout('24px default text', [360, 470, 519, 640, 740, 1280], 741)

  // Invalid scratch values in the generator do not block submitting a valid plan.
  await billing.getByLabel('Première échéance', { exact: true }).fill('99/99/2026')
  await billing.getByLabel('Montant de l’échéance').fill('10.123')
  await billing.getByLabel('Nombre d’échéances').fill('99')
  await expect(billing.getByRole('button', { name: 'Générer les échéances' })).toBeDisabled()
  await saveBtn.click()
  await expect(billing.getByRole('status')).toHaveText('Plan de facturation enregistré.')
})
