// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateInstalments, type BillingPlan } from '../src/domain/billing'
import { forecastBilling } from '../src/domain/billing-forecast'
import type { History } from '../src/domain/periods'
import { Billing } from '../src/ui/dashboard/Billing'
import { BillingSettings } from '../src/ui/dashboard/BillingSettings'
import { Language } from '../src/ui/dashboard/common'
import { base, history } from './fixtures'

/* The billing section and editor on forecasts computed by the real domain code. */
const TODAY = '2026-03-01'
const free = { ...base, subscriptionEurMonth: 0 }
const plan: BillingPlan = {
  supplier: 'Fournisseur Exemple',
  periodStart: '2025-09-01',
  trueUpDate: '2026-09-01',
  estimatedKwh: 3650,
  warningMultiple: 2,
  usageSince: null,
  instalments: generateInstalments('2025-09-05', 11, 60),
}
const steady = (start = '2024-12-01', tariffs = [free]) => history(start, TODAY, () => 10_000, tariffs)

let root: Root | undefined
let requests: { method: string; url: string; body?: BillingPlan }[]
let reply: (method: string, url: string) => { status?: number; body: unknown }
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(TODAY + 'T10:00:00Z') })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  requests = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    requests.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined })
    const { status = 200, body } = reply(method, url)
    return new Response(JSON.stringify(body), { status })
  })
  document.body.innerHTML = '<div id="root"></div>'
})
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
async function render(element: React.ReactNode, en = false) {
  root = createRoot(document.getElementById('root')!)
  act(() => root!.render(<Language.Provider value={en}>{element}</Language.Provider>))
  await settle()
}
/** Text with plain spaces, as it reads. */
const text = (selector = '#root') =>
  document.querySelector(selector)!.textContent!.replace(/[\u00a0\u202f]/g, ' ')
async function show(change: Partial<BillingPlan>, days: History, en = false, today = TODAY) {
  const used = { ...plan, ...change }
  reply = () => ({ body: { plan: used, forecast: forecastBilling(used, today, days) } })
  await render(<Billing />, en)
}

describe('dashboard section', () => {
  it('invites to set up a plan when there is none, in both languages', async () => {
    reply = () => ({ body: { plan: null, forecast: null } })
    await render(<Billing />)
    expect(text()).toContain('Vos mensualités suffiront-elles ?')
    expect(document.querySelector('a.primary')!.getAttribute('href')).toBe('/app/settings#billing')
    act(() => root!.unmount())
    await render(<Billing />, true)
    expect(text()).toContain('Set up the billing plan')
  })

  it('shows an amount to pay, the payments and the level instalment', async () => {
    await show({}, steady())
    expect(text('.metric.trend')).toMatch(/70 €À payerFourchette : de 33 € à 107 €/)
    expect(text('.metric.debit')).toMatch(/60,00 €5 mars 2026Mensualité actuelle : 60,00 €/)
    expect(text('.metric.euro')).toMatch(/362,00 €Payé : 360,00 €, dont 360,00 € supposés/)
    expect(text('.bill')).toContain('Encore à venir (5)300,00 €')
    expect(text('.bill')).toContain('74 €sur chacune des échéances restantes (5)')
    expect(text('.bill')).toContain('66 €pour une année estimée à 730 €, sur 11 échéances')
    expect(text('.energy')).toContain('conforme à l’estimation')
    expect(text()).not.toContain('pourraient changer')
    expect(text()).not.toContain('Historique limité')
  })

  it('shows a refund, recorded and unpaid instalments', async () => {
    const instalments = generateInstalments('2025-09-05', 11, 100).map((row, i) => ({
      ...row,
      paid: [true, false][i] ?? null,
    }))
    await show({ instalments }, steady())
    expect(text('.metric.trend')).toMatch(/270 €RemboursementFourchette : de 233 € à 307 €/)
    expect(text('.bill')).toContain('Enregistré comme payé100,00 €')
    expect(text('.bill')).toContain('Passé, supposé payé400,00 €')
    expect(text('.bill')).toContain('Marqué impayé, non compté100,00 €')
  })

  it('warns of a possible change above the threshold', async () => {
    await show({ warningMultiple: 1 }, steady())
    expect(text('.notice')).toMatch(
      /pourraient changer.*70 €.*dépasse la mensualité \(60,00 €\).*possibilité/,
    )
    act(() => root!.unmount())
    await show({ warningMultiple: 1 }, steady(), true)
    expect(text('.notice')).toMatch(
      /could change.*exceeds the monthly instalment \(60\.00 €\).*only a possibility/,
    )
    act(() => root!.unmount())
    await show({ warningMultiple: 0.996 }, steady())
    expect(text('.notice')).toMatch(/pourraient changer.*dépasse le seuil d’alerte \(59,76 €\)/)
    act(() => root!.unmount())
    await show({ warningMultiple: 0.996 }, steady(), true)
    expect(text('.notice')).toMatch(/could change.*exceeds the warning threshold \(59\.76 €\)/)
    act(() => root!.unmount())
    await show({ warningMultiple: 1.004 }, steady())
    expect(text('.notice')).toMatch(/pourraient changer.*dépasse le seuil d’alerte \(60,24 €\)/)
    act(() => root!.unmount())
    await show({ warningMultiple: 1.004 }, steady(), true)
    expect(text('.notice')).toMatch(/could change.*exceeds the warning threshold \(60\.24 €\)/)
    act(() => root!.unmount())
    await show({ warningMultiple: 1.04 }, steady())
    expect(text('.notice')).toMatch(/pourraient changer.*dépasse 1,04 fois la mensualité \(62,40 €\)/)
    act(() => root!.unmount())
    await show({ warningMultiple: 1.04 }, steady(), true)
    expect(text('.notice')).toMatch(
      /could change.*exceeds 1\.04 times the monthly instalment \(62\.40 €\)/,
    )
    act(() => root!.unmount())
    await show({ warningMultiple: 1.1 }, steady(), true)
    expect(text('.notice')).toMatch(
      /could change.*exceeds 1\.1 times the monthly instalment \(66\.00 €\)/,
    )
    act(() => root!.unmount())

    // 0.996 × 500 € = 498 € threshold, with 499 € balance: never labels 498 € as the 500 € instalment.
    const nearUnitPlan = {
      ...plan,
      warningMultiple: 0.996,
      instalments: generateInstalments('2025-09-05', 11, 500),
    }
    const baseForecast = forecastBilling(nearUnitPlan, TODAY, steady())
    const nearUnitForecast = {
      ...baseForecast,
      balance: { low: 450, value: 499, high: 550 },
      warning: { multiple: 0.996, limitEur: 498, exceeded: true },
    }
    reply = () => ({ body: { plan: nearUnitPlan, forecast: nearUnitForecast } })
    await render(<Billing />)
    expect(text('.notice')).toContain('499 €) dépasse le seuil d’alerte (498,00 €)')
    expect(text('.notice')).not.toContain('1 fois la mensualité')
    act(() => root!.unmount())
    await render(<Billing />, true)
    expect(text('.notice')).toContain('499 €) exceeds the warning threshold (498.00 €)')
    expect(text('.notice')).not.toContain('exceeds the monthly instalment')
    act(() => root!.unmount())

    // 1.996 × 500 € = 998 € threshold, with 999 € balance: never labels 998 € as 2× the 500 € instalment.
    const nearTwoForecast = {
      ...baseForecast,
      balance: { low: 950, value: 999, high: 1050 },
      warning: { multiple: 1.996, limitEur: 998, exceeded: true },
    }
    reply = () => ({
      body: { plan: { ...nearUnitPlan, warningMultiple: 1.996 }, forecast: nearTwoForecast },
    })
    await render(<Billing />)
    expect(text('.notice')).toContain('999 €) dépasse le seuil d’alerte (998,00 €)')
    act(() => root!.unmount())
    await render(<Billing />, true)
    expect(text('.notice')).toContain('999 €) exceeds the warning threshold (998.00 €)')
  })

  it('leaves out a balance that whole euros would show below the threshold', async () => {
    // 1.004 × 60 € = 60.24 € threshold: a 60.36 € balance would read "60 € exceeds 60.24 €".
    const forecast = {
      ...forecastBilling(plan, TODAY, steady()),
      balance: { low: 50, value: 60.36, high: 70 },
      warning: { multiple: 1.004, limitEur: 60.24, exceeded: true },
    }
    reply = () => ({ body: { plan: { ...plan, warningMultiple: 1.004 }, forecast } })
    await render(<Billing />)
    expect(text('.notice')).toContain('Le montant à payer estimé dépasse le seuil d’alerte (60,24 €)')
    act(() => root!.unmount())
    await render(<Billing />, true)
    expect(text('.notice')).toContain(
      'The estimated amount to pay exceeds the warning threshold (60.24 €)',
    )
  })

  it('uses the displayed cent rounding when comparing balance and warning threshold', async () => {
    // 0.5 × 69.99 € = 34.995 €, which displays as 35.00 € while Math.round(34.995 * 100) / 100 is 34.99.
    const halfPlan = {
      ...plan,
      warningMultiple: 0.5,
      instalments: generateInstalments('2025-09-05', 11, 69.99),
    }
    const baseForecast = forecastBilling(halfPlan, TODAY, steady())
    const equalForecast = {
      ...baseForecast,
      balance: { low: 25, value: 35, high: 45 },
      warning: { multiple: 0.5, limitEur: 69.99 * 0.5, exceeded: true },
    }
    reply = () => ({ body: { plan: halfPlan, forecast: equalForecast } })
    await render(<Billing />)
    expect(text('.notice')).toContain(
      'Le montant à payer estimé dépasse 0,5 fois la mensualité (35,00 €)',
    )
    expect(text('.notice')).not.toContain('(35 €)')
    act(() => root!.unmount())
    await render(<Billing />, true)
    expect(text('.notice')).toContain(
      'The estimated amount to pay exceeds 0.5 times the monthly instalment (35.00 €)',
    )
    expect(text('.notice')).not.toContain('(35 €)')
    act(() => root!.unmount())

    const aboveForecast = {
      ...baseForecast,
      balance: { low: 25, value: 35.5, high: 45 },
      warning: { multiple: 0.5, limitEur: 69.99 * 0.5, exceeded: true },
    }
    reply = () => ({ body: { plan: halfPlan, forecast: aboveForecast } })
    await render(<Billing />)
    expect(text('.notice')).toContain(
      'Le montant à payer estimé (36 €) dépasse 0,5 fois la mensualité (35,00 €)',
    )
    act(() => root!.unmount())
    await render(<Billing />, true)
    expect(text('.notice')).toContain(
      'The estimated amount to pay (36 €) exceeds 0.5 times the monthly instalment (35.00 €)',
    )
  })

  it('says that a short history makes a rough estimate', async () => {
    await show({}, steady('2025-10-01'))
    expect(text('.notice')).toMatch(/Historique limité.*28 jours de consommation récente.*saisons/)
    expect(text('.metric.euro')).toContain('≥ 302,00')
    expect(text('.energy')).toContain('Des jours manquent. En les estimant : 1 810 kWh')
    expect(text('.basis')).toContain('30 jours sans relevé complet')
  })

  it('says which usage date is used and why', async () => {
    const moved = history('2025-09-01', TODAY, (d) => (d < '2026-01-10' ? 400 : 12_000), [free])
    await show({}, moved)
    expect(text('.basis')).toMatch(/depuis le 10 janvier 2026 : un changement durable a été détecté/)
    act(() => root!.unmount())
    await show({ usageSince: '2026-02-01' }, moved)
    expect(text('.basis')).toMatch(/depuis le 1 février 2026 : la date que vous avez choisie\./)
    expect(text('.basis')).toContain('Les relevés montrent un changement le 10 janvier 2026.')
    expect(text('.basis')).toContain('revenir à la détection automatique')
  })

  it.each([
    [steady('2026-02-25'), /7 jours de relevés complets parmi les 28 derniers \(4 connus\)/],
    [steady('2026-02-28'), /7 jours de relevés complets parmi les 28 derniers \(1 connu\)/],
    [steady('2024-12-01', []), /Aucun tarif enregistré/],
    [
      steady('2024-12-01', [{ ...free, validFrom: '2025-10-01' }]),
      /avant le 1 octobre 2025. Ajoutez celui en vigueur depuis le 1 septembre 2025/,
    ],
  ])('explains what is missing instead of a figure (%#)', async (days, message) => {
    await show({}, days)
    expect(text('.notice')).toMatch(message)
    expect(text('.metric.trend')).toContain('n. d.')
    expect(text('.bill')).toContain('Indisponible sans coût estimé.')
  })

  it('formats balance ranges cleanly around zero and keeps singular/plural agreement', async () => {
    const baseForecast = forecastBilling(plan, TODAY, steady())
    for (const [balance, fr, en] of [
      [{ low: -0.3, value: 10, high: 20 }, 'Fourchette : de 0 € à 20 €', 'Range: 0 € to 20 €'],
      [{ low: -20, value: -10, high: -0.3 }, 'Fourchette : de 0 € à 20 €', 'Range: 0 € to 20 €'],
      [
        { low: -20, value: -2, high: 15 },
        'Fourchette : de 20 € remboursés à 15 € à payer',
        'Range: 20 € refunded to 15 € to pay',
      ],
      [
        { low: -1, value: 5, high: 15 },
        'Fourchette : de 1 € remboursé à 15 € à payer',
        'Range: 1 € refunded to 15 € to pay',
      ],
    ] as const) {
      reply = () => ({ body: { plan, forecast: { ...baseForecast, balance } } })
      await render(<Billing />)
      expect(text('.metric.trend')).toContain(fr)
      act(() => root!.unmount())
      await render(<Billing />, true)
      expect(text('.metric.trend')).toContain(en)
      act(() => root!.unmount())
    }
    // Single missing day, single remaining instalment, and h3 headings for metrics under h2.
    const oneGap = history('2024-12-01', TODAY, (d) => (d === '2025-11-10' ? null : 10_000), [free])
    const oneLeft = generateInstalments('2025-09-05', 7, 60)
    await show({ instalments: oneLeft }, oneGap)
    expect(text('.basis')).toContain('1 jour sans relevé complet ou sans prix : estimé uniquement')
    expect(text('.bill')).toContain('sur l’échéance restante.')
    expect(document.querySelectorAll('.billing .metric h3')).toHaveLength(4)
    expect(document.querySelectorAll('.billing .metric h2')).toHaveLength(0)
    act(() => root!.unmount())
    await show({ instalments: oneLeft }, oneGap, true)
    expect(text('.bill')).toContain('on the remaining instalment')
  })

  it('handles a period to come, a finished one and no instalment left', async () => {
    await show(
      {
        periodStart: '2026-04-01',
        trueUpDate: '2027-04-01',
        instalments: generateInstalments('2026-04-05', 11, 60),
      },
      steady(),
    )
    expect(text()).toContain('Cette période n’a pas commencé')
    expect(text('.energy')).not.toContain('À ce jour')
    act(() => root!.unmount())
    await show(
      {
        periodStart: '2025-02-01',
        trueUpDate: '2026-02-01',
        instalments: generateInstalments('2025-02-05', 11, 60),
      },
      steady(),
    )
    expect(text()).toContain('Cette période est terminée')
    expect(text('.bill')).toContain('plus aucune échéance à ajuster')
    expect(text('.legend')).not.toContain('Coût estimé')
    expect(text('.legend')).not.toContain('Fourchette')
    act(() => root!.unmount())
    await show({ instalments: generateInstalments('2025-09-05', 6, 60) }, steady())
    expect(text('.metric.debit')).toContain('Plus aucune échéance')
    expect(text('.bill')).toContain('le solde ne peut plus être lissé')
  })

  it('describes the chart in words and in a table', async () => {
    await show({}, steady())
    const slider = document.querySelector('[role=slider]')!
    expect(slider.getAttribute('aria-valuetext')).toContain('Coût réel')
    const rows = [...document.querySelectorAll('tbody tr')].map((row) =>
      row.textContent!.replace(/[\u00a0\u202f]/g, ' '),
    )
    expect(rows).toHaveLength(12)
    expect(rows[0]).toBe('30/09/202560,00 €––60,00 €')
    expect(rows.at(-1)).toBe('31/08/2026–730 €de 693 € à 767 €660,00 €')
  })

  it('leaves no French in the English section', async () => {
    await show({ warningMultiple: 1 }, steady('2025-10-01'), true)
    expect(text()).toContain('From 1 September 2025 to 31 August 2026')
    expect(text()).not.toMatch(/ce jour|période|échéance|versement|régularisation|jours|Fourchette/i)
  })

  it('offers to retry after an error', async () => {
    reply = () => ({ status: 500, body: {} })
    await render(<Billing />)
    expect(document.querySelector('[role=alert]')).not.toBeNull()
  })
})

describe('settings editor', () => {
  const find = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!
  const field = (label: string) => {
    const found = [...document.querySelectorAll('label')].find((one) =>
      one.textContent!.startsWith(label),
    )!
    return (found.control ?? found.querySelector('input, select')) as
      HTMLInputElement | HTMLSelectElement
  }
  const button = (name: string) =>
    [...document.querySelectorAll('button')].find(
      (one) => (one.getAttribute('aria-label') ?? one.textContent) === name,
    )!
  function type(input: HTMLInputElement | HTMLSelectElement, value: string) {
    const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement
    act(() => {
      Object.getOwnPropertyDescriptor(prototype.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(
        new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
      )
    })
  }
  const click = async (element: HTMLElement) => {
    act(() => element.click())
    await settle()
  }
  const save = () => click(button('Enregistrer le plan de facturation'))
  const sent = () => requests.filter(({ method }) => method !== 'GET')

  it('creates a plan from generated instalments, edited one by one', async () => {
    reply = () => ({ body: { plan: null } })
    await render(<BillingSettings />)
    type(field('Fournisseur (facultatif)'), 'Fournisseur Exemple')
    type(field('Estimation du fournisseur'), '3650')
    type(field('Début de la période'), '30/09/2025')
    type(field('Date de régularisation'), '30/09/2026')
    type(field('Première échéance'), '31/10/2025')
    type(field('Montant de l’échéance'), '60')
    await click(button('Générer les échéances'))
    expect(document.querySelectorAll('.instalment')).toHaveLength(11)
    expect((field('Date 5') as HTMLInputElement).value).toBe('28/02/2026')
    const row = (i: number) => document.querySelectorAll('.instalment')[i]
    type(row(0).querySelector('select')!, 'paid')
    type(row(1).querySelector('select')!, 'unpaid')
    type(row(2).querySelector<HTMLInputElement>('input[type=number]')!, '45.5')
    await click(button('Supprimer l’échéance 11'))
    await save()
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatchObject({ method: 'PUT', url: '/api/settings/billing' })
    const { instalments, ...rest } = sent()[0].body!
    expect(rest).toEqual({
      supplier: 'Fournisseur Exemple',
      periodStart: '2025-09-30',
      trueUpDate: '2026-09-30',
      estimatedKwh: 3650,
      warningMultiple: 2,
      usageSince: null,
    })
    expect(instalments).toHaveLength(10)
    expect(instalments.slice(0, 3)).toEqual([
      { date: '2025-10-31', amountEur: 60, paid: true },
      { date: '2025-11-30', amountEur: 60, paid: false },
      { date: '2025-12-31', amountEur: 45.5, paid: null },
    ])
    expect(text('[role=status]')).toBe('Plan de facturation enregistré.')
    // Generating again keeps what was recorded for a date.
    type(field('Montant de l’échéance'), '70')
    await click(button('Générer les échéances'))
    expect(row(0).querySelector('select')!.value).toBe('paid')
  })

  it('chooses a usage date, then returns to automatic detection', async () => {
    reply = () => ({ body: { plan: { ...plan, usageSince: '2026-01-10' } } })
    await render(<BillingSettings />)
    expect((field('Consommation depuis le') as HTMLInputElement).value).toBe('10/01/2026')
    type(field('Consommation depuis le'), '15/01/2026')
    await save()
    type(field('Consommation à prendre en compte'), 'auto')
    expect(document.querySelector('[role=status]')!.textContent).toBe('')
    await save()
    expect(sent().map(({ body }) => body!.usageSince)).toEqual(['2026-01-15', null])
  })

  it('refuses an inconsistent plan before sending it, and reports a refusal', async () => {
    reply = (method) => (method === 'PUT' ? { status: 400, body: {} } : { body: { plan } })
    await render(<BillingSettings />)
    type(field('Date de régularisation'), '01/09/2027')
    find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await settle()
    expect(sent()).toHaveLength(0)
    expect(text('[role=status]')).toContain('400 jours')
    type(field('Date de régularisation'), '01/09/2026')
    await save()
    expect(text('[role=status]')).toContain('Vérifiez les dates et les montants')
  })

  it('deletes the plan only after a confirmation', async () => {
    reply = (method) => ({ body: method === 'GET' ? { plan } : { ok: true } })
    await render(<BillingSettings />)
    await click(button('Supprimer le plan'))
    await click(button('Annuler'))
    expect(sent()).toHaveLength(0)
    await click(button('Supprimer le plan'))
    await click(button('Supprimer définitivement'))
    expect(sent()).toEqual([{ method: 'DELETE', url: '/api/settings/billing', body: undefined }])
    expect(document.querySelectorAll('.instalment')).toHaveLength(0)
    expect((field('Début de la période') as HTMLInputElement).value).toBe('')
    expect((field('Fournisseur') as HTMLInputElement).value).toBe('')
    expect(text('[role=status]')).toBe('Plan de facturation supprimé.')
  })

  it('does not let invalid generator scratch values block saving a valid plan', async () => {
    reply = () => ({ body: { plan } })
    await render(<BillingSettings />)
    type(field('Première échéance'), '99/99/2026')
    type(field('Montant de l’échéance'), '10.123')
    type(field('Nombre d’échéances'), '99')
    expect((button('Générer les échéances') as HTMLButtonElement).disabled).toBe(true)
    const mainForm = find<HTMLFormElement>('form:not([hidden])')
    expect(mainForm.checkValidity()).toBe(true)
    await save()
    expect(sent()).toHaveLength(1)
    expect(text('[role=status]')).toBe('Plan de facturation enregistré.')
  })

  it('disables delete controls while a save or delete request is pending', async () => {
    let finish!: (response: Response) => void
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET')
        return Promise.resolve(new Response(JSON.stringify({ plan }), { status: 200 }))
      return new Promise<Response>((resolve) => {
        finish = resolve
      })
    })
    await render(<BillingSettings />)
    act(() => button('Enregistrer le plan de facturation').click())
    expect((button('Supprimer le plan') as HTMLButtonElement).disabled).toBe(true)
    finish(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    await settle()
    expect((button('Supprimer le plan') as HTMLButtonElement).disabled).toBe(false)
    await click(button('Supprimer le plan'))
    act(() => button('Supprimer définitivement').click())
    expect((button('Supprimer définitivement') as HTMLButtonElement).disabled).toBe(true)
    expect((button('Annuler') as HTMLButtonElement).disabled).toBe(true)
    finish(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    await settle()
    expect(text('[role=status]')).toBe('Plan de facturation supprimé.')
  })

  it('is translated', async () => {
    reply = () => ({ body: { plan } })
    await render(<BillingSettings />, true)
    expect(text()).toContain('Generate monthly instalments')
    expect(text()).not.toMatch(/échéance|période|régularisation|enregistrer|supprimer/i)
  })
})
