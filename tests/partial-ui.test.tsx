// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findAnomalies } from '../src/domain/anomalies'
import { noMissingDays, type Availability, type MissingDays } from '../src/domain/availability'
import { costIntervals, dayEnergy } from '../src/domain/cost'
import { addDays, eachDate } from '../src/domain/dates'
import { forecastMonth, forecastRange } from '../src/domain/forecast'
import type { Interval } from '../src/domain/intervals'
import { periodRange, summarize, type History, type PeriodKind } from '../src/domain/periods'
import type { Tariff, TempoColor } from '../src/domain/tariff'
import App from '../src/ui/dashboard/App'
import { base, curve, hphc, pricing, record, tempo } from './fixtures'

/*
 * The dashboard on answers computed by the real domain code from an invented history. The browser
 * tests in `e2e/` run it on the real Worker.
 */
const TODAY = '2026-05-10'

type Home = {
  tariffs?: Tariff[]
  colors?: Record<string, TempoColor>
  totals?: Record<string, number>
  curves?: Record<string, Interval[]>
  power?: string[]
  weather?: string[]
  collection?: {
    status?: Availability['collection']['status']
    failing?: boolean
    missing?: Partial<Record<'energy' | 'loadCurve' | 'maxPower', Partial<MissingDays>>>
  }
}
const totals = (start: string, end: string, wh = 24_000) =>
  Object.fromEntries(eachDate(start, end).map((date) => [date, wh]))
const curves = (start: string, end: string) =>
  Object.fromEntries(eachDate(start, end).map((date) => [date, curve(date, () => 1000)]))

/** Answers of the API for a home. Same shapes as the Worker, which has its own tests. */
function api(home: Home) {
  const { tariffs = [hphc], colors, totals = {}, curves = {}, power = [], weather = [] } = home
  const dates = [...new Set([...Object.keys(totals), ...Object.keys(curves)])].sort()
  const history: History = {
    days: new Map(
      dates.map((date) => [
        date,
        record(
          date,
          totals[date] ?? null,
          curves[date],
          tariffs.findLast((t) => t.validFrom <= date),
        ),
      ]),
    ),
    power: new Map(power.map((date) => [date, { date, va: 4000, at: date + ' 19:00:00' }])),
    pricing: pricing(tariffs, colors),
  }
  const all = [...dates, ...power, ...weather].sort()
  const inside = (list: string[], start: string, end: string) => ({
    first: list[0] ?? null,
    last: list.at(-1) ?? null,
    days: list.filter((date) => date >= start && date < end).length,
  })
  return (url: URL): unknown => {
    const at = (name: string) => url.searchParams.get(name)!
    const kind = at('period') as PeriodKind
    switch (url.pathname) {
      case '/api/summary': {
        const summary = summarize(kind, at('date'), TODAY, history)
        const intervals = costIntervals(curves[at('date')] ?? [], history.pricing)
        return kind === 'day' ? { ...summary, intervals } : summary
      }
      case '/api/availability': {
        const { start, endExclusive } = periodRange(kind, at('date'))
        const meter = [...dates, ...power].sort()
        const month = dates.filter((date) => date.slice(0, 7) === start.slice(0, 7))
        const known = inside(dates, start, endExclusive)
        const missing = home.collection?.missing
        return {
          period: kind,
          start,
          endExclusive,
          first: all[0] ?? null,
          last: all.at(-1) ?? null,
          stored: {
            energy: known,
            loadCurve: inside(Object.keys(curves).sort(), start, endExclusive),
            maxPower: inside(power, start, endExclusive),
            weather: inside(weather, start, endExclusive),
          },
          previous: meter.findLast((date) => date < start) ?? null,
          next: meter.find((date) => date >= endExclusive) ?? null,
          wider:
            known.days || !month.length
              ? []
              : [{ period: 'month', date: month.at(-1)!, days: month.length }],
          tariffFrom: tariffs[0]?.validFrom ?? null,
          collection: {
            status: home.collection?.status ?? 'off',
            failing: home.collection?.failing ?? false,
            missing: {
              energy: { ...noMissingDays(), ...missing?.energy },
              loadCurve: { ...noMissingDays(), ...missing?.loadCurve },
              maxPower: { ...noMissingDays(), ...missing?.maxPower },
            },
          },
        } satisfies Availability
      }
      case '/api/forecast':
        expect(forecastRange(TODAY).endExclusive).toBe('2026-06-01')
        return forecastMonth(TODAY, history)
      case '/api/anomalies': {
        const endExclusive = addDays(at('date'), 1)
        return findAnomalies(
          { start: addDays(endExclusive, -Number(at('days'))), endExclusive },
          history,
        )
      }
      default: {
        const list = eachDate(at('from'), addDays(at('to'), 1))
        if (at('kind') === 'intervals') return list.flatMap((date) => curves[date] ?? [])
        return list.flatMap((date, i) => {
          const day = history.days.get(date)
          if (!day) return []
          const { wh, whole } = dayEnergy(day)
          return [{ date, wh, whole: Number(whole), tmean: weather.includes(date) ? 5 + (i % 9) : null }]
        })
      }
    }
  }
}

let root: Root | undefined
let requests: string[]
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(TODAY + 'T10:00:00Z') })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  vi.stubGlobal('localStorage', {})
  requests = []
  history.replaceState(null, '', '/app')
  document.body.innerHTML = '<div id="root"></div>'
})
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
}
/** Opens the dashboard as a user does, then goes to a view and a date through its controls. */
async function open(home: Home, view?: PeriodKind, date?: string) {
  const answer = api(home)
  vi.stubGlobal('fetch', async (path: string) => {
    requests.push(path)
    return new Response(JSON.stringify(answer(new URL(path, 'http://localhost'))))
  })
  act(() => {
    root = createRoot(document.getElementById('root')!)
    root.render(<App />)
  })
  await settle()
  if (date) await pick(date)
  if (view) await click(all('.periods button')[['day', 'week', 'month', 'year'].indexOf(view)])
}
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const text = (selector: string) =>
  (document.querySelector(selector)?.textContent ?? '').replace(/[\u00a0\u202f]/g, ' ')
const click = async (element: HTMLElement) => {
  act(() => element.click())
  await settle()
}
const picker = () => document.querySelector<HTMLInputElement>('.picker input')!
async function pick(date: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(picker(), date)
    picker().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle()
}
const button = (name: string) => all('button').find((el) => el.textContent!.includes(name))!
const [previous, next] = [0, 2].map((i) => () => all('.picker button')[i] as HTMLButtonElement)
const period = () => text('.picker .calendar button').replace('Choisir une date, ', '')
const statuses = () => all('.slot').map((slot) => slot.dataset.status)
/** What a screen reader says of each point, walking through the chart with the arrow keys. */
function tooltips(selector = '.consumption .plot') {
  const plot = document.querySelector<HTMLElement>(selector)!
  const press = (key: string) =>
    act(() => void plot.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
  press('Home')
  return Array.from({ length: Number(plot.getAttribute('aria-valuemax')) }, (_, i) => {
    if (i) press('ArrowRight')
    return plot.getAttribute('aria-valuetext')!.replace(/[\u00a0\u202f]/g, ' ')
  })
}

const complete: Home = {
  totals: totals('2026-02-01', '2026-05-10'),
  curves: curves('2026-02-01', '2026-05-10'),
  power: eachDate('2026-02-01', '2026-05-10'),
  weather: eachDate('2026-02-01', '2026-05-10'),
}
/** April: totals only up to the 9th, nothing on the 10th and 11th, half of the 12th, then curves. */
const mixed: Home = {
  totals: { ...totals('2026-03-01', '2026-04-10'), ...totals('2026-04-13', '2026-05-10') },
  curves: {
    ...curves('2026-04-13', '2026-05-10'),
    '2026-04-12': curve('2026-04-12', () => 1000).slice(0, 24),
  },
  power: eachDate('2026-04-20', '2026-05-10'),
  weather: eachDate('2026-04-01', '2026-04-21'),
}

describe('complete data', () => {
  it('adds no notice, label or extra legend', async () => {
    await open(complete, 'month', '2026-04-15')
    expect(all('.notice, .statuses, .swatch, .metric .warn:not(:has(+ *))')).toHaveLength(0)
    expect(document.body.textContent).not.toMatch(/≥|[Ee]stimation|Partiel/)
    expect(text('.metric.bolt')).toContain('720 kWh')
    expect(text('.metric.bolt .detail')).toMatch(/3,2 % vs mois préc\.$/)
    expect(text('.bill .pill')).toBe('Complet')
    expect(text('.insights')).not.toMatch(/[Vv]érifi(és|able)|nuits? connue/)
    expect(tooltips()[0]).toMatch(/^Mer\. 1 avr\.\n24 kWh · \d,\d\d €$/)
  })
})

describe('day view', () => {
  it('shows the week around a day that only has a total', async () => {
    await open(mixed, 'day', '2026-04-08')
    expect(text('.notice')).toContain(
      'Seul le total de cette journée est connu. Détail horaire indisponible avant le 12 avril 2026.',
    )
    expect(text('.metric.bolt')).toContain('24 kWh')
    expect(text('.consumption h2')).toBe('Totaux journaliers de la semaine')
    expect(statuses()).toEqual(['total', 'total', 'total', 'total', 'missing', 'missing', 'partial'])
    expect(all('.slot.current')).toHaveLength(1)
    expect(all('.slot')[2].classList).toContain('current')
    await click(button('Voir la semaine'))
    expect(requests.at(-1)).not.toContain('period=day')
    expect(period()).toBe('6 avr. – 12 avr. 2026')
  })

  it('keeps the curve of a partial day, with a gap that is not joined', async () => {
    const hours = curve('2026-04-20', () => 1000).filter((_, i) => i < 16 || i >= 24)
    await open({ ...mixed, curves: { ...mixed.curves, '2026-04-20': hours } }, 'day', '2026-04-20')
    expect(text('.notice')).toContain('Courbe de charge disponible pour 20 h sur 24 h.')
    expect(text('.notice')).toContain('Le total vient du relevé journalier et couvre toute la journée.')
    expect(all('.gap')).toHaveLength(1)
    expect(all('.curve path[stroke]')).toHaveLength(2)
    expect(tooltips()).toContain('08:00 – 12:00\nAucun relevé')
    expect(text('.metric.bolt strong')).toBe('24 kWh')
    expect(text('.metric.euro')).toContain('Estimation')
  })

  it('calls the energy of a partial day without a total a minimum, not an estimate', async () => {
    await open(mixed, 'day', '2026-04-12')
    expect(text('.notice')).toContain('Courbe de charge disponible pour 12 h sur 24 h.')
    expect(text('.notice')).toContain('sont des minimums')
    expect(text('.metric.bolt strong')).toBe('≥ 12 kWh')
    expect(text('.metric.euro')).toContain('Rien à comparer (la veille sans relevé)')
    expect(document.querySelector('main')!.textContent).not.toMatch(/répartition tarifaire .* estimé/i)
    // Half a day of daytime hours says nothing of the habits of the home.
    expect(text('.insights')).not.toContain('heures pleines')
  })

  it('draws a measured zero, and no price for lack of a tariff', async () => {
    const home = {
      tariffs: [{ ...hphc, validFrom: '2026-04-01' }],
      totals: totals('2026-03-01', '2026-05-01', 0),
    }
    await open(home, 'day', '2026-03-18')
    expect(text('.metric.bolt strong')).toBe('0 kWh')
    expect(all('.bar.zero')).toHaveLength(7)
    expect(text('.split')).toContain('Aucune énergie à répartir.')
    expect(text('.notice')).toContain(
      'Aucun tarif avant le 1 avril 2026 : le coût total est indisponible.',
    )
    await click(button('€'))
    expect(text('.consumption')).toContain('La consommation reste affichée en kWh.')
  })

  it('uses kW when an unpriced day has a load curve, in both languages', async () => {
    const home = { tariffs: [], curves: curves('2026-04-20', '2026-04-21') }
    await open(home, 'day', '2026-04-20')
    await click(button('€'))
    expect(text('.consumption')).toContain('La consommation reste affichée en kW.')
    act(() => root!.unmount())
    vi.stubGlobal('localStorage', { language: 'en' })
    await open(home, 'day', '2026-04-20')
    await click(button('€'))
    expect(text('.consumption')).toContain('Consumption is still shown in kW.')
  })
})

describe('mixed periods', () => {
  it('tells the four kinds of days apart, in energy and in cost', async () => {
    await open(mixed, 'month', '2026-04-15')
    const expected = [
      ...Array(9).fill('total'),
      'missing',
      'missing',
      'partial',
      ...Array(18).fill('full'),
    ]
    for (const unit of ['kWh', '€']) {
      await click(button(unit))
      expect(statuses()).toEqual(expected)
      expect(all('.statuses span').map((el) => el.textContent)).toEqual([
        'Avec détail horaire',
        'Total du jour, détail horaire incomplet',
        'Jour partiel (minimum)',
        'Aucun relevé',
      ])
      const tips = tooltips()
      expect(tips).toHaveLength(30)
      expect(tips[0]).toMatch(/^Mer\. 1 avr\.\n24 kWh · [\d,]+ € \(estimation\)\nTotal journalier seul$/)
      expect(tips[9]).toBe('Ven. 10 avr.\nAucun relevé')
      expect(tips[11]).toMatch(/\n≥ 12 kWh · ≥ [\d,]+ €\nJour partiel \(minimum\)$/)
      expect(tips[20]).not.toContain('estimation')
    }
    // Missing days have no bar at all.
    expect(all('.bar')).toHaveLength(28)
  })

  it('counts the known days and labels every estimate', async () => {
    await open(mixed, 'month', '2026-04-15')
    const notice = text('.notice')
    expect(notice).toContain(
      'Données disponibles pour 28 jours sur 30, dont 1 jour en partie seulement.',
    )
    expect(notice).toContain('Seul le total journalier est connu pour 9 jours.')
    expect(notice).toContain('Détail horaire indisponible avant le 12 avril 2026.')
    expect(notice).toContain('estimés pour 9 jours, en supposant une consommation régulière')
    expect(text('.metric.euro')).toContain('≥')
    expect(text('.metric.euro .pill')).toBe('Estimation')
    expect(text('.split .pill')).toBe('Estimation · 9 jours')
    expect(text('.bill')).toContain('Répartition estimée')
    expect(text('.bill')).toContain('Avril 2026 · 27 jours complets')
    // The forecast only rests on detailed days, except those of early April.
    expect(text('.forecast')).toContain('D’après 27 jours parmi les 28 derniers.')
  })

  it('compares the days that are complete on both sides', async () => {
    await open(mixed, 'month', '2026-04-15')
    expect(text('.metric.bolt .detail')).toContain(
      'par jour vs mois préc., sur 27 jours complets des deux côtés',
    )
  })

  it('says what the other cards rest on', async () => {
    await open(mixed, 'month', '2026-04-15')
    expect(text('.metric.peak')).toContain('D’après 11 jours sur 30')
    expect(text('.metric.moon')).toContain('D’après 19 nuits sur 30')
    expect(text('.heat')).toContain('Relevés horaires pour 19 jours sur 30')
    expect(all('.matrix .is-missing')).toHaveLength(11 * 24 + 12)
    expect(text('.heat .scale')).toContain('Aucun relevé')
    // Weather is known up to the 20th, energy is not whole on three of those days.
    expect(text('.weather')).toContain('Consommation et météo connues pour 17 jours sur 30')
    // Every day uses the same energy: there is no correlation to show.
    expect(text('.weather')).not.toContain('Corrélation')
    expect(text('.insights')).toContain(
      'Vérifiés sur 30 jours : consommation 27, puissance maximale 11.',
    )
  })

  it('marks an hour that is only covered in part', async () => {
    const hours = curve('2026-04-20', () => 1000).filter((_, i) => i !== 5)
    await open({ ...mixed, curves: { ...mixed.curves, '2026-04-20': hours } }, 'week', '2026-04-20')
    expect(all('.matrix .is-incomplete')).toHaveLength(1)
    expect(text('.heat .scale')).toContain('Heure incomplète')
    act(() =>
      all('.matrix .is-incomplete')[0].dispatchEvent(new Event('pointerdown', { bubbles: true })),
    )
    expect(text('.heat .scale')).toContain('02:00 · ≥ 0,5 kWh (30 min / 60)')
  })

  it('distinguishes incomplete months of a year', async () => {
    await open(mixed, 'year', '2026-04-15')
    expect(statuses()).toEqual(['missing', 'missing', 'total', 'partial', 'full'])
    expect(tooltips()[3]).toContain('Données pour 28 jours sur 30')
  })

  it('needs no estimate with a base tariff', async () => {
    await open({ ...mixed, tariffs: [base] }, 'month', '2026-04-15')
    expect(document.querySelector('main .metrics')!.textContent).not.toContain('Estimation')
    expect(text('.split')).not.toContain('Estimation')
    expect(statuses().slice(0, 2)).toEqual(['total', 'total'])
  })

  it('adds no trailing space when daily-only days are not before the first curve', async () => {
    await open({ totals: totals('2026-04-01', '2026-05-01') }, 'month', '2026-04-15')
    const items = all('.notice p, .notice li').map((el) => el.textContent ?? '')
    expect(items.some((line) => line === 'Seuls les totaux journaliers sont connus.')).toBe(true)
    expect(items.every((line) => !line.endsWith(' '))).toBe(true)
  })

  it('estimates Tempo days the same way, and explains an unknown colour', async () => {
    const colors: Record<string, TempoColor> = Object.fromEntries(
      eachDate('2026-02-28', '2026-05-10').map((date) => [date, 'blue']),
    )
    await open({ ...mixed, tariffs: [tempo], colors }, 'month', '2026-03-15')
    expect(text('.metric.euro .pill')).toBe('Estimation')
    expect(text('.split')).toContain('Estimation · 31 jours')
    act(() => root!.unmount())
    delete colors['2026-03-10']
    await open({ ...mixed, tariffs: [tempo], colors }, 'month', '2026-03-15')
    expect(text('.metric.euro')).toContain('n. d.')
    // Its night until 06:00 is billed at the colour of the day before, so two days lack one.
    expect(text('.metric.euro')).toContain('Couleur Tempo inconnue (2 jours)')
    expect(text('.bill')).toMatch(
      /Partie chiffrée : [\d,]+ € d’énergie\. [\d,]+ kWh restent sans prix\./,
    )
    await click(button('€'))
    expect(statuses().filter((status) => status === 'unpriced')).toHaveLength(2)
  })

  it('raises no tip from a split that is mostly estimated', async () => {
    // Six off-peak hours: an even use puts three quarters of the energy at peak rates.
    const tariffs = [{ ...hphc, offPeak: [{ start: 0, end: 360 }] }]
    await open({ totals: totals('2026-03-01', '2026-05-10'), tariffs }, 'month', '2026-04-15')
    expect(text('.split')).toContain('75 %')
    expect(text('.insights')).not.toContain('heures pleines')
  })

  it('keeps the rest visible without any highest power, or without its limit', async () => {
    await open({ ...complete, power: [] }, 'month', '2026-04-15')
    expect(text('.metric.peak')).toContain('Aucun relevé de puissance')
    expect(text('.metric.bolt')).toContain('720')
    act(() => root!.unmount())
    await open({ ...complete, tariffs: [] }, 'month', '2026-04-15')
    expect(text('.metric.peak')).toContain('4 kVA')
    expect(text('.metric.peak')).toContain('Puissance souscrite inconnue')
    expect(text('.metric.euro')).toContain('Aucun tarif enregistré')
  })
})

describe('no data', () => {
  it('has a clear state and no way to get lost on an empty instance', async () => {
    await open({})
    expect(text('.empty h2')).toBe('Aucune donnée pour le moment')
    expect(all('.picker button').every((el) => (el as HTMLButtonElement).disabled)).toBe(true)
    expect(text('main')).not.toContain('récupération')
  })

  it('leads from an empty week to its month and to the nearest data', async () => {
    const home = {
      totals: { ...totals('2026-03-01', '2026-03-05'), ...totals('2026-03-28', '2026-05-10') },
    }
    await open(home, 'week', '2026-03-18')
    expect(text('.empty')).toContain('Mars 2026 contient des données pour 8 jours.')
    expect(all('.plot, .metrics')).toHaveLength(0)
    await click(button('Données précédentes'))
    expect(period()).toBe('2 mars – 8 mars 2026')
    await click(next())
    expect(text('.empty h2')).toBe('Aucun relevé sur cette période')
    await click(button('Voir le mois'))
    expect(period()).toBe('Mars 2026')
    expect(all('.slot')).toHaveLength(31)
  })

  it('stays coherent with only highest powers or only temperatures', async () => {
    await open({ ...complete, power: eachDate('2026-01-05', '2026-01-20') }, 'month', '2026-01-10')
    expect(text('.notice')).toContain('Aucun relevé de consommation sur cette période.')
    expect(text('.metric.peak')).toContain('4 kVA')
    expect(text('.metric.bolt')).toContain('Aucun relevé de consommation')
    expect(all('.plot')).toHaveLength(0)
    expect(text('.insights')).not.toContain('Aucune alerte sur les relevés')
    act(() => root!.unmount())
    await open({ ...complete, weather: eachDate('2026-01-05', '2026-02-10') }, 'month', '2026-01-10')
    expect(text('.empty')).toContain('Seules des températures sont enregistrées à ces dates.')
  })
})

describe('collection', () => {
  const home = (collection: Home['collection']): Home => ({ ...mixed, collection })
  const missing = {
    energy: { pending: 2 },
    loadCurve: { retrying: 11 },
    maxPower: { noData: 19 },
  }

  it('says what is on its way, was asked for, or does not exist', async () => {
    await open(home({ status: 'active', failing: true, missing }), 'month', '2026-04-15')
    const notice = text('.notice')
    expect(notice).toContain('Historique en cours de récupération : consommation (2 jours).')
    expect(notice).toContain(
      'Déjà demandé, une nouvelle tentative est prévue : détail horaire (11 jours).',
    )
    expect(notice).toContain('Enedis n’a pas de données : puissance maximale (19 jours).')
    expect(notice).toContain('La dernière tentative a échoué.')
  })

  it.each([
    ['paused', 'Récupération en pause'],
    ['blocked', 'Récupération suspendue après un refus de Conso API'],
    ['silent', 'Le collecteur ne donne plus de nouvelles'],
  ] as const)('does not promise anything when it is %s', async (status, message) => {
    await open(home({ status, missing: { energy: { stopped: 2 } } }), 'month', '2026-04-15')
    expect(text('.notice')).toContain(message + ' : consommation (2 jours).')
    expect(text('.notice')).not.toContain('en cours de récupération')
  })

  it('stays neutral when nothing explains the gap', async () => {
    await open(home({ missing: { energy: { unknown: 2 } } }), 'month', '2026-04-15')
    expect(text('.notice')).not.toMatch(/Enedis|cupération|collecteur/)
  })
})

describe('navigation', () => {
  it('opens on the latest readings when yesterday is long past them', async () => {
    await open({ totals: totals('2025-11-10', '2026-02-04') })
    expect(period()).toBe('Février 2026')
    expect(text('.notice')).toContain('Les derniers relevés datent du 3 février 2026.')
    expect(next().disabled).toBe(true)
    // The date itself moved too, not only the month.
    await click(button('Jour'))
    expect(period()).toBe('3 février 2026')
    expect(text('.notice')).not.toContain('Les derniers relevés')
  })

  it('stops at the first and last periods with data, and crosses the gaps', async () => {
    await open({
      totals: { ...totals('2026-01-20', '2026-01-25'), ...totals('2026-04-01', '2026-05-10') },
      power: ['2025-12-30'],
    })
    expect(period()).toBe('Mai 2026')
    expect(next().disabled).toBe(true)
    const seen = []
    while (!previous().disabled) {
      await click(previous())
      seen.push(period())
    }
    expect(seen).toEqual(['Avril 2026', 'Mars 2026', 'Février 2026', 'Janvier 2026', 'Décembre 2025'])
    expect([picker().min, picker().max]).toEqual(['2025-12-30', '2026-05-09'])
    for (const view of ['Semaine', 'Année', 'Jour']) {
      await click(button(view))
      expect(picker().value >= '2025-12-30' && picker().value <= '2026-05-09').toBe(true)
    }
  })

  it('still works when the availability cannot be read', async () => {
    const answer = api(complete)
    await open(complete)
    act(() => root!.unmount())
    vi.stubGlobal('fetch', async (path: string) =>
      path.startsWith('/api/availability')
        ? new Response('{}', { status: 500 })
        : new Response(JSON.stringify(answer(new URL(path, 'http://localhost')))),
    )
    act(() => {
      root = createRoot(document.getElementById('root')!)
      root.render(<App />)
    })
    await settle()
    expect(text('.metric.bolt')).toContain('216 kWh')
    expect(previous().disabled).toBe(false)
  })
})

it('has an English text for every message', async () => {
  vi.stubGlobal('localStorage', { language: 'en' })
  const missing = { energy: { recent: 1, pending: 2, retrying: 3, tooOld: 4, noData: 5 } }
  await open(
    { ...mixed, collection: { status: 'active', failing: true, missing } },
    'month',
    '2026-04-15',
  )
  expect(text('.notice')).toContain('Data available for 28 days out of 30, 1 day of them only in part.')
  expect(text('.notice')).toContain('Hourly detail is not available before 12 April 2026.')
  expect(text('.notice')).toContain('History is being retrieved: consumption (2 days).')
  expect(tooltips()[0]).toMatch(/\(estimate\)\nDaily total only$/)
  const french = /[àâçèéêîôû]|\b(jours?|sur|aucun|données|relevé|détail)\b/i
  expect(text('main')).not.toMatch(french)
  await click(all('.periods button')[0])
  await pick('2026-04-10')
  expect(text('main')).toContain('No readings for this period')
  expect(text('main')).not.toMatch(french)
})
