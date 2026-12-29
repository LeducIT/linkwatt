// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DashboardSettings } from '../src/domain/dashboard'
import App from '../src/ui/dashboard/App'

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
const cost = {
  energyEur: null,
  subscriptionEur: null,
  totalEur: null,
  lowerBound: false,
  unpricedWh: 0,
}
const summary = {
  period: 'month',
  start: '2024-01-01',
  endExclusive: '2024-02-01',
  totalWh: 1000,
  avgDailyWh: null,
  baseloadW: null,
  maxPower: null,
  cost,
  buckets: {},
  series: [],
  completeness: { complete: false, splitEstimated: false, missingDays: 0, partialDays: 0 },
  comparison: { previous: { totalWh: 2000, cost, avgDailyWh: null }, deltaWh: -1000, deltaEur: null },
}

type Reply = { status?: number; body: unknown }
let requests: { method: string; url: string; body?: string }[]
let reply: (method: string, url: string) => Reply
const sent = (method: string) => requests.filter((r) => r.method === method)

function respond(method: string, url: string): Reply {
  if (url.startsWith('/api/settings')) return { body: method === 'POST' ? { refreshed: 0 } : settings }
  if (url.startsWith('/api/summary')) return { body: summary }
  if (url.startsWith('/api/forecast'))
    return { body: { today: '2024-01-15', toDate: { cost }, projection: null } }
  if (url.startsWith('/api/anomalies')) return { body: { energy: [], power: [] } }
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
