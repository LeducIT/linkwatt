// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Availability } from '../src/domain/availability'
import type { DashboardSettings } from '../src/domain/dashboard'
import { summarize } from '../src/domain/periods'
import App from '../src/ui/dashboard/App'
import { base, history as days } from './fixtures'

const DARK = '(prefers-color-scheme: dark)'
const WIDE = '(min-width: 740px)'
const matching = new Set<string>()
const listeners = new Map<string, Set<() => void>>()

function setMedia(query: string, matches: boolean) {
  if (matches) matching.add(query)
  else matching.delete(query)
  act(() => listeners.get(query)?.forEach((listener) => listener()))
}

const settings: DashboardSettings = {
  weather: { latitude: null, longitude: null },
  tariffs: [
    {
      validFrom: '2024-01-01',
      kind: 'base',
      prices: { base: 0.2 },
      offPeak: [],
      subscribedKva: 6,
      subscriptionEurMonth: 12,
    },
  ],
  jobs: [],
}
// A complete January of 1 kWh a day, after a December of 2 kWh a day.
const summary = summarize(
  'month',
  '2024-01-01',
  '2024-02-15',
  days('2023-12-01', '2024-02-01', (date) => (date < '2024-01-01' ? 2000 : 1000), [base]),
)
const { cost, completeness } = summary
const stored = { first: '2023-12-01', last: '2024-01-31', days: 31 }
const none = { first: null, last: null, days: 0 }
const missing = { recent: 0, pending: 0, retrying: 0, stopped: 0, tooOld: 0, noData: 0, unknown: 0 }
const availability: Availability = {
  period: 'month',
  start: '2024-01-01',
  endExclusive: '2024-02-01',
  first: '2023-12-01',
  last: '2024-01-31',
  stored: { energy: stored, loadCurve: none, maxPower: none, weather: none },
  previous: '2023-12-31',
  next: null,
  wider: [],
  tariffFrom: '2020-01-01',
  collection: {
    status: 'off',
    failing: false,
    missing: { energy: missing, loadCurve: missing, maxPower: missing },
  },
}

type Reply = { status?: number; body: unknown }
let requests: { method: string; url: string; body?: string }[]
let reply: (method: string, url: string) => Reply
const sent = (method: string) => requests.filter((r) => r.method === method)

function respond(method: string, url: string): Reply {
  if (url.startsWith('/api/settings')) return { body: method === 'POST' ? { refreshed: 0 } : settings }
  if (url.startsWith('/api/summary')) return { body: summary }
  if (url.startsWith('/api/forecast'))
    return {
      body: {
        today: '2024-01-15',
        toDate: { totalWh: null, cost, completeness },
        recentDays: 0,
        projection: null,
      },
    }
  if (url.startsWith('/api/availability')) return { body: availability }
  if (url.startsWith('/api/anomalies'))
    return { body: { energy: [], power: [], checkedDays: { energy: 0, power: 0 } } }
  return { body: [] }
}

let root: Root | undefined

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return matching.has(query)
    },
    addEventListener: (_: string, listener: () => void) => {
      if (!listeners.has(query)) listeners.set(query, new Set())
      listeners.get(query)!.add(listener)
    },
    removeEventListener: (_: string, listener: () => void) => listeners.get(query)?.delete(listener),
  }))
  const store: Record<string, string> = {}
  vi.stubGlobal('localStorage', store)
  requests = []
  reply = respond
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    requests.push({ method, url, body: init?.body as string | undefined })
    const { status = 200, body } = reply(method, url)
    return new Response(JSON.stringify(body), { status })
  })
  matching.clear()
  listeners.clear()
  delete document.documentElement.dataset.theme
  document.body.innerHTML = '<div id="root"></div>'
})

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.unstubAllGlobals()
  history.replaceState(null, '', '/')
})

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!
const click = async (element: HTMLElement) => {
  act(() => element.click())
  await settle()
}

async function render(path = '/app') {
  history.replaceState(null, '', path)
  act(() => {
    root = createRoot(document.getElementById('root')!)
    root.render(<App />)
  })
  await settle()
}

const status = () => find('.contract [role="status"]').textContent
const retry = () => find<HTMLButtonElement>('.contract form > .link')

async function saveMonthlyFee(value: string) {
  find<HTMLInputElement>('[name="subscriptionEurMonth"]').value = value
  await click(find('.contract .primary'))
}

describe('contract save', () => {
  it('sends only the changed fields, then recalculates until nothing is left', async () => {
    let batches = 2
    reply = (method, url) =>
      method === 'POST' ? { body: { refreshed: batches-- } } : respond(method, url)
    await render('/app/settings')
    await saveMonthlyFee('15')
    expect(JSON.parse(sent('PATCH')[0].body!)).toEqual({
      tariff: { validFrom: '2024-01-01', subscriptionEurMonth: 15 },
    })
    expect(sent('POST')).toHaveLength(3)
    expect(status()).toBe('Modifications enregistrées.')
  })

  it.each([
    [400, 'Vérifiez les tarifs et les plages sans chevauchement, puis réessayez.'],
    [500, 'Échec de l’enregistrement. Réessayez.'],
  ])('reports a %i from the write and does not recalculate', async (code, message) => {
    reply = (method, url) => (method === 'PATCH' ? { status: code, body: {} } : respond(method, url))
    await render('/app/settings')
    await saveMonthlyFee('15')
    expect(status()).toBe(message)
    expect(sent('POST')).toHaveLength(0)
    expect(retry()).toBeNull()
  })

  it('still recalculates, and keeps the saved value, when the reload fails', async () => {
    await render('/app/settings')
    reply = (method, url) => (method === 'GET' ? { status: 503, body: {} } : respond(method, url))
    await saveMonthlyFee('15')
    expect(sent('POST')).toHaveLength(1)
    expect(status()).toBe('Modifications enregistrées.')
    expect(find<HTMLInputElement>('[name="subscriptionEurMonth"]').value).toBe('15')
    // Going back to the old value is still a change against the saved one.
    await saveMonthlyFee('12')
    expect(JSON.parse(sent('PATCH')[1].body!).tariff.subscriptionEurMonth).toBe(12)
  })

  it('offers to resume when the write succeeds but the recalculation fails', async () => {
    await render('/app/settings')
    reply = (method, url) => (method === 'PATCH' ? respond(method, url) : { status: 503, body: {} })
    await saveMonthlyFee('15')
    expect(retry().textContent).toBe('Contrat enregistré. Reprendre le calcul')
    reply = respond
    await click(retry())
    expect(sent('PATCH')).toHaveLength(1)
    expect(status()).toBe('Modifications enregistrées.')
  })
})

describe('dates and times', () => {
  const type = (element: HTMLInputElement, value: string) =>
    act(() => {
      // React only sees a change made through the native setter.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const paste = (element: HTMLInputElement, value: string) =>
    // Mimic browser maxLength enforcement on paste so a length cap cannot hide truncation bugs.
    type(element, element.maxLength >= 0 ? value.slice(0, element.maxLength) : value)
  const field = (name: string) => find<HTMLInputElement>(`[name="${name}"]`)
  const offPeak: DashboardSettings = {
    ...settings,
    tariffs: [
      {
        ...settings.tariffs[0],
        kind: 'hphc',
        prices: { hp: 0.2, hc: 0.15 },
        offPeak: [{ start: 1320, end: 360 }],
      },
    ],
    jobs: [{ dataset: 'daily', status: 'ok', lastSuccess: '2026-12-29T21:00:00Z' }],
  }
  const openSettings = async () => {
    reply = (method, url) =>
      method === 'GET' && url.startsWith('/api/settings') ? { body: offPeak } : respond(method, url)
    await render('/app/settings')
  }

  it('shows 24-hour times and day-first dates, without native time or visible date text', async () => {
    await openSettings()
    expect([field('start').value, field('end').value]).toEqual(['22:00', '06:00'])
    expect(document.querySelector('input[type="time"]')).toBeNull()
    for (const native of document.querySelectorAll('input[type="date"]'))
      expect(native.closest('.calendar')).not.toBeNull()
    expect(find<HTMLInputElement>('.date-input input').value).toBe('01/01/2024')
    expect(find('.contract select option').textContent).toBe('01/01/2024 · HP/HC · 6 kVA')
    expect(find('.job p').textContent).toBe('29 déc. 2026, 22:00')
  })

  it('normalises typed off-peak hours and sends them as minutes', async () => {
    await openSettings()
    type(field('start'), '2330')
    act(() => field('start').dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(field('start').value).toBe('23:30')
    type(field('end'), '7h30')
    await click(find('.contract .primary'))
    expect(JSON.parse(sent('PATCH')[0].body!).tariff.offPeak).toEqual([{ start: 1410, end: 450 }])
  })

  it('does not save a 12-hour or impossible time, including pasted 12-hour values', async () => {
    await openSettings()
    expect(field('start').maxLength).toBe(-1)
    expect(field('end').maxLength).toBe(-1)
    for (const value of ['24:00', '10 PM', '10:00 PM', '06:00 AM']) {
      paste(field('start'), value)
      expect(field('start').value).toBe(value)
      expect(field('start').checkValidity()).toBe(false)
      await click(find('.contract .primary'))
    }
    expect(sent('PATCH')).toHaveLength(0)
  })

  it('keeps native date inputs out of the tab order behind keyboard-operable buttons', async () => {
    const pickers: HTMLInputElement[] = []
    const showPicker = function (this: HTMLInputElement) {
      pickers.push(this)
    }
    const checkCalendars = (container: HTMLElement, count: number) => {
      const inputs = [...container.querySelectorAll<HTMLInputElement>('.calendar input[type="date"]')]
      const buttons = [...container.querySelectorAll<HTMLButtonElement>('.calendar button')]
      expect(inputs).toHaveLength(count)
      expect(buttons).toHaveLength(count)
      for (let i = 0; i < count; i++) {
        expect(inputs[i].tabIndex).toBe(-1)
        expect(inputs[i].getAttribute('aria-hidden')).toBe('true')
        expect(buttons[i].type).toBe('button')
        expect(buttons[i].tabIndex).toBe(0)
        inputs[i].showPicker = showPicker
        act(() => buttons[i].click())
        expect(pickers.at(-1)).toBe(inputs[i])
      }
    }

    // Header date picker and CSV export dialog.
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '')
      }
    }
    await render('/app')
    checkCalendars(find('.picker'), 1)
    await click(find('.tools .primary'))
    checkCalendars(find('dialog'), 2)
    expect(
      [...find('dialog').querySelectorAll<HTMLInputElement>('.date-input input[type="text"]')].map(
        (el) => el.labels?.[0]?.textContent,
      ),
    ).toEqual(['Du', 'Au'])

    // Settings effective date picker (for a new version).
    act(() => root?.unmount())
    root = undefined
    await openSettings()
    const version = find('.contract select') as HTMLElement & { value: string }
    act(() => {
      version.value = ''
      version.dispatchEvent(new Event('change', { bubbles: true }))
    })
    checkCalendars(find('.contract'), 1)
    expect(
      find<HTMLInputElement>('.contract .date-input input[type="text"]').labels?.[0]?.textContent,
    ).toBe('Date d’effet')
    expect(sent('PATCH')).toHaveLength(0)
  })

  it('takes a typed or picked effective date for a new version', async () => {
    await openSettings()
    const version = find('.contract select') as HTMLElement & { value: string }
    act(() => {
      version.value = ''
      version.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const typed = () => find<HTMLInputElement>('.date-input input')
    type(typed(), '31/02/2027')
    expect(typed().validationMessage).toBe('Saisissez une date au format JJ/MM/AAAA.')
    type(find('.calendar input'), '2027-02-01')
    expect(typed().value).toBe('01/02/2027')
    expect(field('validFrom').value).toBe('2027-02-01')
    await click(find('.contract .primary'))
    expect(JSON.parse(sent('PATCH')[0].body!).tariff.validFrom).toBe('2027-02-01')
  })

  it('validates export date bounds and requests valid ranges as ISO days', async () => {
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '')
      }
    }
    await render('/app')
    await click(find('.tools .primary'))
    const [from, to] = [
      ...find('dialog').querySelectorAll<HTMLInputElement>('.date-input input[type="text"]'),
    ]
    expect(from.value).toMatch(/^\d{2}\/\d{2}\/\d{4}$/)
    expect(to.value).toMatch(/^\d{2}\/\d{2}\/\d{4}$/)

    // Reversed range: "Au" rejects a day earlier than "Du".
    type(from, '15/01/2024')
    type(to, '10/01/2024')
    expect(to.validationMessage).toBe('Date minimale : 15/01/2024')

    // Future date: rejected by max={parisToday()}.
    type(to, '31/12/2099')
    expect(to.validationMessage).toMatch(/^Date maximale : \d{2}\/\d{2}\/\d{4}$/)

    // Valid range: submits ISO days to /api/readings.
    type(from, '05/01/2024')
    type(to, '10/01/2024')
    expect(from.checkValidity()).toBe(true)
    expect(to.checkValidity()).toBe(true)
    await click(find('dialog .primary'))
    expect(requests.some((r) => r.url === '/api/readings?kind=days&from=2024-01-05&to=2024-01-10')).toBe(
      true,
    )
  })
})

describe('layout and theme', () => {
  const header = () => [...find('header .wrap').children].map((el) => el.className || el.tagName)
  const panels = () => [...find('.panels').children].map((el) => el.classList[1])

  it('keeps the DOM order, and so the tab order, equal to the visual order', async () => {
    await render()
    expect(header()).toEqual(['brand', 'tools', 'NAV'])
    expect(panels()).toEqual(['consumption', 'bill', 'split', 'heat', 'weather', 'insights'])
    setMedia(WIDE, true)
    expect(header()).toEqual(['brand', 'NAV', 'tools'])
    expect(panels()).toEqual(['consumption', 'split', 'heat', 'bill', 'weather', 'insights'])
  })

  it('follows the operating system until a theme is chosen', async () => {
    await render()
    const theme = () => document.documentElement.dataset.theme
    expect(theme()).toBeUndefined()
    setMedia(DARK, true)
    expect(find('[aria-label="Mode clair"]')).not.toBeNull()
    await click(find('[aria-label="Mode clair"]'))
    expect(theme()).toBe('light')
    setMedia(DARK, false)
    setMedia(DARK, true)
    expect(theme()).toBe('light')
  })

  it('says the trend direction in words and marks absent values without a unit', async () => {
    await render()
    expect(find('.metric.bolt .detail').textContent).toContain('En baisse de 50 %')
    expect(find('.metric.moon strong').textContent).toBe('n.\u00a0d. ')
  })

  it('opens the settings with a trailing slash', async () => {
    await render('/app/settings/')
    expect(find('h1').textContent).toBe('Réglages')
  })
})
