import { useState, type ReactNode } from 'react'
import type { Availability } from '../../domain/availability'
import { addDays, dayBounds, daysBetween, parisClock, parisOffsetMinutes } from '../../domain/dates'
import type { Aggregate } from '../../domain/periods'
import { pearson } from '../../domain/stats'
import type { Bucket } from '../../domain/tariff'
import { State, useLocale } from './common'
import {
  api,
  clampStart,
  coverageOf,
  hourly,
  knownDays,
  lastKnowableDay,
  readings,
  useData,
  type Coverage,
  type Summary,
} from './data'
import { clock, hourTick } from './format'
import { priceGap, type Show } from './Notice'

const colors: Record<Bucket, string> = {
  base: 'var(--green)',
  hp: 'var(--hp)',
  hc: 'var(--hc)',
  blue_hp: 'var(--blue-hp)',
  blue_hc: 'var(--blue-hc)',
  white_hp: 'var(--white-hp)',
  white_hc: 'var(--white-hc)',
  red_hp: 'var(--red-hp)',
  red_hc: 'var(--red-hc)',
}
type Part = { key: Bucket | 'unknown'; wh: number; eur: number | null; color: string; name: string }
function useSplit(s: Summary) {
  const { band, en } = useLocale()
  const parts: Part[] = []
  for (const key of Object.keys(colors) as Bucket[]) {
    const data = s.buckets[key]
    if (data) parts.push({ key, ...data, color: colors[key], name: band[key] })
  }
  if (s.cost.unpricedWh > 0)
    parts.push({
      key: 'unknown',
      wh: s.cost.unpricedWh,
      eur: null,
      color: 'var(--muted)',
      name: en ? 'Unpriced' : 'Sans prix',
    })
  return parts
}

export function Split({ summary: s }: { summary: Summary }) {
  const { en, kwh, number, eur, count } = useLocale()
  const c = s.completeness
  const parts = useSplit(s)
  const total = s.totalWh ?? 0
  const [active, setActive] = useState<Part['key']>()
  const selection = parts.find((p) => p.key === active)
  let offset = 0
  return (
    <section className="card split">
      <h2>{en ? 'Tariff breakdown' : 'Répartition tarifaire'}</h2>
      {!total ? (
        <State>
          {s.totalWh === null
            ? en
              ? 'No consumption reading to split.'
              : 'Aucun relevé de consommation à répartir.'
            : en
              ? 'No usage to split.'
              : 'Aucune énergie à répartir.'}
        </State>
      ) : (
        <>
          {(c.splitEstimated || s.cost.lowerBound) && (
            <p>
              {c.splitEstimated && (
                <span className="pill warn">
                  {(en ? 'Estimate' : 'Estimation') +
                    (s.period === 'day' ? '' : ` · ${count(c.splitEstimatedDays)}`)}
                </span>
              )}{' '}
              {s.cost.lowerBound && (en ? 'Share of the known energy' : 'Part de l’énergie connue')}
            </p>
          )}
          <div className="ring">
            <svg viewBox="0 0 120 120" aria-hidden="true">
              {parts.map((p) => {
                const length = (p.wh / total) * 100
                const start = offset
                offset += length
                return (
                  <circle
                    key={p.key}
                    cx="60"
                    cy="60"
                    r="52"
                    pathLength="100"
                    fill="none"
                    stroke={p.color}
                    opacity={!selection || selection === p ? 1 : 0.45}
                    onPointerEnter={() => setActive(p.key)}
                    onPointerLeave={() => setActive(undefined)}
                    strokeWidth="15"
                    strokeDasharray={
                      Math.max(0, length - (length >= 100 ? 0 : Math.min(0.55, length * 0.1))) + ' 100'
                    }
                    strokeDashoffset={-start}
                    transform="rotate(-90 60 60)"
                  />
                )
              })}
            </svg>
            <div>
              <strong>{selection ? eur(selection.eur) : number(total / 1000, 2)}</strong>
              {selection?.name ?? 'kWh'}
            </div>
          </div>
          <div>
            {parts.map((p) => (
              <button
                type="button"
                className="part"
                key={p.key}
                aria-description={eur(p.eur)}
                aria-pressed={p === selection}
                onClick={() => setActive(selection === p ? undefined : p.key)}
                onBlur={() => setActive(undefined)}
              >
                <i style={{ background: p.color }} />
                {p.name}
                <b>{kwh(p.wh)}</b>
                <span>{number((p.wh / total) * 100, 0)} %</span>
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  )
}

export function ceiling(max: number) {
  if (max <= 0) return 1
  const factor = 10 ** Math.floor(Math.log10(max / 4))
  return Math.ceil(max / (4 * factor)) * 4 * factor
}

/** `missing`: nothing to point at, but the gap is still announced. */
export type Point = { x: number; y: number; label: string; missing?: boolean }
export function Plot({
  points,
  unit,
  max,
  children,
  ticks,
  scatter = false,
}: {
  points: Point[]
  unit: string
  max: number
  children: ReactNode
  ticks: { x: number; text: string }[]
  scatter?: boolean
}) {
  const { number, en } = useLocale()
  const [active, setActive] = useState<number>()
  const point = active === undefined ? undefined : points[active]
  return (
    <div
      className="plot"
      role="slider"
      aria-label={unit + (en ? ', arrow keys to explore' : ', utiliser les flèches pour explorer')}
      aria-valuemin={1}
      aria-valuemax={points.length}
      aria-valuenow={(active ?? 0) + 1}
      aria-valuetext={(point ?? points[0])?.label}
      tabIndex={0}
      onFocus={() => setActive((a) => a ?? 0)}
      onBlur={() => setActive(undefined)}
      onKeyDown={(event) => {
        const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 1, ArrowDown: -1 }[event.key]
        if (delta) {
          event.preventDefault()
          setActive(Math.max(0, Math.min(points.length - 1, (active ?? 0) + delta)))
        }
        if (event.key === 'Escape') setActive(undefined)
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          setActive(event.key === 'Home' ? 0 : points.length - 1)
        }
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setActive(undefined)
      }}
      onPointerMove={locate}
      onPointerDown={locate}
    >
      <span className="y-unit">{unit}</span>
      {[0, 1, 2, 3, 4].map((i) => (
        <div className="gridline" key={i} style={{ bottom: i * 25 + '%' }}>
          <span>{number((i * max) / 4, 4)}</span>
        </div>
      ))}
      {ticks.map(({ x, text }, i) => (
        <span className="tick" key={i} style={{ left: x * 100 + '%' }}>
          {text}
        </span>
      ))}
      {children}
      {point && (
        <>
          <div
            className={'guide' + (point.missing ? ' none' : '')}
            style={{ left: point.x * 100 + '%', bottom: point.y * 100 + '%' }}
          />
          <div
            className="tip"
            style={{
              left: `clamp(92px, ${point.x * 100}%, 100% - 92px)`,
              top: point.y > 0.55 ? '58%' : '2%',
            }}
          >
            {point.label}
          </div>
        </>
      )}
    </div>
  )
  function locate(e: React.PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    let nearest = Infinity
    let index = 0
    points.forEach(({ x, y }, i) => {
      const distance =
        (x * rect.width - e.clientX + rect.left) ** 2 +
        (scatter ? ((1 - y) * rect.height - e.clientY + rect.top) ** 2 : 0)
      if (distance < nearest) {
        nearest = distance
        index = i
      }
    })
    setActive(index)
  }
}

type Status = Coverage | 'unpriced'

/** Each status on its own, in the order of the legend. Only those of the chart are listed. */
function useStatusNames(year: boolean): Record<Status, string> {
  const { en } = useLocale()
  return year
    ? {
        full: en ? 'Complete month' : 'Mois complet',
        total: en ? 'Totals known, hourly detail incomplete' : 'Totaux connus, détail horaire incomplet',
        partial: en ? 'Some days missing (minimum)' : 'Jours manquants (minimum)',
        missing: en ? 'No reading' : 'Aucun relevé',
        unpriced: en ? 'Price unavailable' : 'Prix indisponible',
      }
    : {
        full: en ? 'With hourly detail' : 'Avec détail horaire',
        total: en ? 'Daily total, hourly detail incomplete' : 'Total du jour, détail horaire incomplet',
        partial: en ? 'Partial day (minimum)' : 'Jour partiel (minimum)',
        missing: en ? 'No reading' : 'Aucun relevé',
        unpriced: en ? 'Price unavailable' : 'Prix indisponible',
      }
}

/** One bar per day, or per month of a year. A day or month without data keeps its hatched slot. */
function Bars({ summary: s, money, chosen }: { summary: Summary; money: boolean; chosen?: string }) {
  const { en, date, eur, kwh, count } = useLocale()
  const parts = useSplit(s)
  const year = s.period === 'year'
  const names = useStatusNames(year)
  const rows = s.series.map((row) => {
    const value = money ? row.cost.totalEur : row.totalWh === null ? null : row.totalWh / 1000
    const coverage = coverageOf(row)
    const status: Status = value === null && coverage !== 'missing' ? 'unpriced' : coverage
    return { row, value: coverage === 'missing' ? null : value, coverage, status }
  })
  const max = ceiling(Math.max(...rows.map(({ value }) => value ?? 0)))
  const name = (row: Aggregate) =>
    date(row.start, year ? { month: 'long' } : { day: 'numeric', month: 'short', weekday: 'short' })

  /** What the tooltip says: the figures, then what they are worth. */
  function describe(row: Aggregate, coverage: Coverage) {
    const c = row.completeness
    if (coverage === 'missing') return `${name(row)}\n${names.missing}`
    const bound = row.cost.lowerBound ? '≥ ' : ''
    const cost =
      row.cost.totalEur === null
        ? names.unpriced.toLowerCase()
        : bound +
          eur(row.cost.totalEur) +
          (c.splitEstimated ? (en ? ' (estimate)' : ' (estimation)') : '')
    const lines = [name(row), `${bound}${kwh(row.totalWh)} · ${cost}`]
    if (row.cost.totalEur === null && c.splitEstimated)
      lines.push(en ? 'Estimated breakdown' : 'Répartition estimée')
    if (year && coverage === 'partial')
      lines.push(
        en
          ? `Data for ${count(knownDays(row))} out of ${c.elapsedDays}`
          : `Données pour ${count(knownDays(row))} sur ${c.elapsedDays}`,
      )
    else if (coverage !== 'full')
      lines.push(
        !year && coverage === 'total' && c.dailyOnlyDays
          ? en
            ? 'Daily total only'
            : 'Total journalier seul'
          : names[coverage],
      )
    return lines.join('\n')
  }

  const points = rows.map(({ row, value, coverage }, i): Point => ({
    x: (i + 0.5) / rows.length,
    y: (value ?? 0) / max,
    label: describe(row, coverage),
    missing: value === null,
  }))
  const ticks = rows.flatMap(({ row }, i) => {
    if (i % Math.ceil(rows.length / (year ? 12 : 9)) !== 0) return []
    const text = year
      ? date(row.start, { month: 'short' }).replace('.', '')
      : s.period === 'week'
        ? name(row).slice(0, 3)
        : row.start.slice(8)
    return [{ x: points[i].x, text }]
  })
  const found = new Set(rows.map(({ status }) => status))
  const statuses = (Object.keys(names) as Status[]).filter((status) => found.has(status))
  return (
    <>
      <Plot points={points} max={max} ticks={ticks} unit={money ? '€' : 'kWh'}>
        <div className="bars">
          {rows.map(({ row, value, status }) => (
            <div
              className={`slot is-${status}` + (row.start === chosen ? ' current' : '')}
              data-status={status}
              key={row.start}
            >
              {value !== null && (
                // A measured zero keeps a thin line, unlike a missing day.
                <div
                  className={'bar' + (value === 0 ? ' zero' : '')}
                  style={{ height: (value / max) * 100 + '%' }}
                >
                  {money ? (
                    <div style={{ flex: 1, color: 'var(--green)' }} />
                  ) : (
                    parts.map((p) => (
                      <div
                        key={p.key}
                        style={{
                          color: p.color,
                          flex:
                            p.key === 'unknown' ? row.cost.unpricedWh : (row.buckets[p.key]?.wh ?? 0),
                        }}
                      />
                    ))
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </Plot>
      <div className="legend">
        {money ? (
          <span>{en ? 'Includes subscription' : 'Abonnement inclus'}</span>
        ) : (
          parts.map((p) => (
            <span key={p.key}>
              <i style={{ background: p.color }} />
              {p.name}
            </span>
          ))
        )}
      </div>
      {/* Complete data needs no key. */}
      {statuses.some((status) => status !== 'full') && (
        <div className="legend statuses">
          {statuses.map((status) => (
            <span key={status}>
              <i className={'swatch is-' + status} />
              {names[status]}
            </span>
          ))}
        </div>
      )}
    </>
  )
}

/** The load curve of a day. Hours without a reading are hatched, and never joined by the line. */
function Curve({ summary: s, money }: { summary: Summary; money: boolean }) {
  const { en, number, eur } = useLocale()
  const intervals = s.intervals ?? []
  const { start, end } = dayBounds(s.start)
  const values = intervals.map((i) => (money ? i.eur : (i.wh * 60) / i.minutes / 1000))
  const max = ceiling(Math.max(...values.map((v) => v ?? 0)))
  const unpriced = en ? 'price unavailable' : 'prix indisponible'
  const x = (utc: number) => (utc - start) / (end - start)
  const ticks: { x: number; text: string }[] = []
  for (let t = start; t < end - 3600; t += 4 * 3600)
    ticks.push({ x: x(t), text: hourTick(Math.floor(parisClock(t).minute / 60)) })
  ticks.push({ x: 1, text: hourTick(24) })
  const time = (utc: number) =>
    (utc === end ? '24:00' : clock(parisClock(utc).minute)) +
    (end - start === 90000 ? ' UTC+' + parisOffsetMinutes(utc * 1000) / 60 : '')

  const points: Point[] = []
  const gaps: { from: number; to: number }[] = []
  const paths: { line: string; area: string }[] = []
  const gap = (from: number, to: number) => {
    gaps.push({ from: x(from), to: x(to) })
    points.push({
      x: (x(from) + x(to)) / 2,
      y: 0,
      label: `${time(from)} – ${time(to)}\n${en ? 'No reading' : 'Aucun relevé'}`,
      missing: true,
    })
  }
  let segment = ''
  let first = 0
  let cursor = start
  intervals.forEach((v, i) => {
    const value = values[i]
    const stop = v.startUtc + v.minutes * 60
    if (v.startUtc > cursor) gap(cursor, v.startUtc)
    cursor = stop
    const left = x(v.startUtc),
      right = x(stop)
    const y = (value ?? 0) / max
    points.push({
      x: (left + right) / 2,
      y,
      label: `${time(v.startUtc)} · ${v.minutes} min\n${number((v.wh * 60) / v.minutes / 1000, 2)} kW · ${v.eur === null ? unpriced : eur(v.eur)}`,
      missing: value === null,
    })
    if (value === null) {
      gaps.push({ from: left, to: right })
      return
    }
    if (!segment) {
      first = left
      segment = `M${left * 1000},${100 - y * 100}`
    }
    segment += ` L${(left + right) * 500},${100 - y * 100}`
    if (values[i + 1] == null || intervals[i + 1]?.startUtc !== stop) {
      segment += ` L${right * 1000},${100 - y * 100}`
      paths.push({ line: segment, area: segment + ` L${right * 1000},100 L${first * 1000},100Z` })
      segment = ''
    }
  })
  // The hours to come of a day in progress are not missing.
  const uncovered = cursor < end && !s.inProgress
  if (uncovered) gap(cursor, end)
  const missing = points.some((p) => p.missing)
  return (
    <>
      <Plot points={points} max={max} ticks={ticks} unit={money ? '€' : 'kW'}>
        {gaps.map(({ from, to }) => (
          <div
            className="gap"
            key={from}
            style={{ left: from * 100 + '%', width: (to - from) * 100 + '%' }}
          />
        ))}
        <svg className="curve" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="wash" x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="var(--green)" stopOpacity=".32" />
              <stop offset="1" stopColor="var(--green)" stopOpacity=".025" />
            </linearGradient>
          </defs>
          {paths.map(({ line, area }, i) => (
            <g key={i}>
              <path d={area} fill="url(#wash)" />
              <path
                d={line}
                fill="none"
                stroke="var(--green)"
                strokeWidth="3"
                vectorEffect="non-scaling-stroke"
                strokeLinejoin="round"
              />
            </g>
          ))}
        </svg>
      </Plot>
      <div className="legend">
        <span>
          {(money
            ? en
              ? 'Energy per interval'
              : 'Énergie par intervalle'
            : en
              ? 'Mean per interval'
              : 'Moyenne par intervalle') + (en ? ' · Paris time' : ' · Heure de Paris')}
        </span>
        {missing && (
          <span>
            <i className="swatch is-missing" />
            {money
              ? en
                ? 'No reading or no price'
                : 'Sans relevé ou sans prix'
              : en
                ? 'No reading'
                : 'Aucun relevé'}
          </span>
        )}
      </div>
    </>
  )
}

export function Consumption({
  summary: s,
  found,
  show,
}: {
  summary: Summary
  found?: Availability
  show: Show
}) {
  const locale = useLocale()
  const { en } = locale
  const [money, setMoney] = useState(false)
  const day = s.period === 'day'
  const curve = day && !!s.intervals?.length
  // Without a curve, a day is shown among the totals of its week. Nothing is split by hour.
  const week = useData(day && !curve && s.totalWh !== null ? 'week' + s.start : null, (signal) =>
    api<Summary>(`summary?period=week&date=${s.start}`, { signal }),
  )
  const chart = day ? week.data : s
  const heading = {
    day: curve
      ? en
        ? 'Load curve'
        : 'Courbe de charge'
      : en
        ? 'Daily totals of the week'
        : 'Totaux journaliers de la semaine',
    month: en ? 'Daily usage' : 'Consommation quotidienne',
    week: en ? 'Daily usage' : 'Consommation quotidienne',
    year: en ? 'Monthly usage' : 'Consommation mensuelle',
  }
  const priced = curve
    ? s.intervals!.some(({ eur }) => eur !== null)
    : !!chart?.series.some(({ cost, totalWh }) => cost.totalEur !== null && totalWh !== null)
  const gap = priceGap(chart ?? s, found?.tariffFrom, locale)
  return (
    <section className="card consumption">
      <div className="row">
        <h2>{heading[s.period]}</h2>
        <div className="segment units">
          {[false, true].map((m) => (
            <button key={String(m)} aria-pressed={money === m} onClick={() => setMoney(m)}>
              {m ? '€' : curve ? 'kW' : 'kWh'}
            </button>
          ))}
        </div>
      </div>
      {s.totalWh === null && !curve ? (
        <State>
          {en
            ? 'No consumption reading for this period.'
            : 'Aucun relevé de consommation sur cette période.'}
        </State>
      ) : !curve && !chart ? (
        <State error={week.error} />
      ) : money && !priced ? (
        <State>
          {en ? 'Prices unavailable' : 'Prix indisponibles'}
          {gap && (en ? ': ' : ' : ') + gap[0].toLowerCase() + gap.slice(1)}.{' '}
          {en
            ? `Consumption is still shown in ${curve ? 'kW' : 'kWh'}.`
            : `La consommation reste affichée en ${curve ? 'kW' : 'kWh'}.`}
        </State>
      ) : curve ? (
        <Curve key={String(money)} summary={s} money={money} />
      ) : (
        <Bars key={String(money)} summary={chart!} money={money} chosen={day ? s.start : undefined} />
      )}
      {day && !curve && chart && (
        <button className="link" onClick={() => show('week', s.start)}>
          {en ? 'View the week' : 'Voir la semaine'}
        </button>
      )}
    </section>
  )
}

export function Heatmap({ summary: s }: { summary: Summary }) {
  const { en, date, number, count } = useLocale()
  const to = lastKnowableDay(s)
  const from = clampStart(s.period === 'day' ? addDays(to, -6) : s.start)
  const { data, error } = useData(from + to, (signal) => readings('intervals', from, to, signal))
  const grid = hourly(data ?? [], from, to)
  const max = Math.max(...grid.flatMap((row) => row.hours.map((v) => v ?? 0)), 0.01)
  const [cell, setCell] = useState<number>()
  const row = cell === undefined ? undefined : grid[Math.floor(cell / 24)]
  const h = (cell ?? 0) % 24
  const hour = row?.hours[h]
  const noReading = en ? 'No reading' : 'Aucun relevé'
  const partial = (r: (typeof grid)[number], i: number) =>
    r.hours[i] !== null && r.minutes[i] < r.expected[i]
  const value = !row
    ? ''
    : row.expected[h] === 0
      ? en
        ? 'Hour skipped by the clock change'
        : 'Heure sautée au changement d’heure'
      : hour == null
        ? noReading
        : (partial(row, h) ? '≥ ' : '') +
          number(hour, 3) +
          ' kWh' +
          (partial(row, h) ? ` (${row.minutes[h]} min / ${row.expected[h]})` : '')
  const label = row ? date(row.date) + ' · ' + clock(h * 60) + ' · ' + value : null
  const missing = grid.some((r) => r.hours.some((v, i) => v === null && r.expected[i] > 0))
  const incomplete = grid.some((r) => r.hours.some((_, i) => partial(r, i)))
  const detailed = grid.filter((r) => r.hours.some((v) => v !== null)).length
  return (
    <section className="card heat">
      <h2>{en ? 'Hourly usage' : 'Consommation horaire'}</h2>
      <p>
        {date(from)} – {date(to)} · Europe/Paris
      </p>
      {!data ? (
        <State error={error} />
      ) : !data.length ? (
        <State>
          {en
            ? 'No hourly readings for these dates. Daily totals cannot be split by hour.'
            : 'Aucun relevé horaire à ces dates. Un total journalier ne peut pas être réparti par heure.'}
        </State>
      ) : (
        <>
          {detailed < grid.length && (
            <p>
              {en
                ? `Hourly readings for ${count(detailed)} out of ${grid.length}`
                : `Relevés horaires pour ${count(detailed)} sur ${grid.length}`}
            </p>
          )}
          <div
            className="matrix"
            role="slider"
            tabIndex={0}
            aria-label={en ? 'Hourly kWh' : 'kWh par heure'}
            aria-valuemin={1}
            aria-valuemax={grid.length * 24}
            aria-valuenow={(cell ?? 0) + 1}
            aria-valuetext={label ?? undefined}
            onFocus={() => setCell((c) => c ?? 0)}
            onBlur={() => setCell(undefined)}
            onPointerLeave={(e) => {
              if (e.pointerType === 'mouse') setCell(undefined)
            }}
            onKeyDown={(e) => {
              const dx = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 24, ArrowUp: -24 }[e.key]
              if (dx) {
                e.preventDefault()
                setCell(Math.max(0, Math.min(grid.length * 24 - 1, (cell ?? 0) + dx)))
              }
            }}
          >
            <div>
              <span />
              {Array.from({ length: 6 }, (_, i) => (
                <span style={{ gridColumn: 'span 4' }} key={i}>
                  {hourTick(i * 4)}
                </span>
              ))}
            </div>
            {grid.map((r, j) => (
              <div key={r.date}>
                <span>{grid.length > 7 ? r.date.slice(8) : date(r.date, { weekday: 'short' })}</span>
                {r.hours.map((v, i) => (
                  <div
                    key={i}
                    className={
                      (cell === j * 24 + i ? 'chosen ' : '') +
                      (r.expected[i] === 0
                        ? 'skipped'
                        : v === null
                          ? 'is-missing'
                          : partial(r, i)
                            ? 'is-incomplete'
                            : '')
                    }
                    onPointerEnter={() => setCell(j * 24 + i)}
                    onPointerDown={() => setCell(j * 24 + i)}
                    style={{
                      background:
                        v === null
                          ? undefined
                          : `color-mix(in srgb,var(--green) ${Math.round(10 + 90 * Math.sqrt(v / max))}%,var(--surface))`,
                    }}
                  />
                ))}
              </div>
            ))}
          </div>
          <div className="scale">
            {label ?? (
              <>
                {missing && (
                  <>
                    <i className="swatch is-missing" /> <b>{noReading}</b>
                  </>
                )}
                {incomplete && (
                  <>
                    <i className="swatch is-incomplete" />{' '}
                    <b>{en ? 'Incomplete hour' : 'Heure incomplète'}</b>
                  </>
                )}
                0 <span /> {number(max, 2)} kWh
              </>
            )}
          </div>
        </>
      )}
    </section>
  )
}

export function Weather({ summary: s }: { summary: Summary }) {
  const { en, number, date, kwh, count } = useLocale()
  const to = lastKnowableDay(s)
  const from = clampStart(s.period === 'day' ? addDays(to, -29) : s.start)
  const { data, error } = useData(from + to, (signal) => readings('days', from, to, signal))
  const samples = (data ?? []).flatMap((d) =>
    d.wh !== null && d.tmean !== null && d.whole
      ? [{ temp: d.tmean, kwh: d.wh / 1000, date: d.date }]
      : [],
  )
  const days = daysBetween(from, to) + 1
  const whole = (data ?? []).some((d) => d.wh !== null && d.whole)
  const warm = (data ?? []).some((d) => d.tmean !== null)
  const temps = samples.map((p) => p.temp)
  const energy = samples.map((p) => p.kwh)
  const min = Math.floor(Math.min(...temps)) - 1
  const step = Math.ceil((Math.max(...temps) + 1 - min) / 4)
  const max = ceiling(Math.max(...energy))
  const points = samples.map((p) => ({
    x: (p.temp - min) / (4 * step),
    y: p.kwh / max,
    label: `${date(p.date)}\n${number(p.temp)} °C · ${kwh(p.kwh * 1000)}`,
  }))
  const correlation = pearson(temps, energy)
  return (
    <section className="card weather">
      <h2>{en ? 'Temperature and usage' : 'Température et consommation'}</h2>
      {!data ? (
        <State error={error} />
      ) : !points.length ? (
        <State>
          {!whole
            ? en
              ? 'No day with a complete consumption to plot.'
              : 'Aucune journée avec une consommation complète à représenter.'
            : !warm
              ? en
                ? 'No temperature on record for these dates.'
                : 'Aucune température enregistrée à ces dates.'
              : en
                ? 'No daily usage paired with weather data.'
                : 'Aucune journée avec consommation et météo disponibles.'}
        </State>
      ) : (
        <>
          <p>
            {date(from)} – {date(to)}
            {correlation !== null &&
              ` · ${en ? 'Correlation' : 'Corrélation'} ${number(correlation, 2)}`}
            {samples.length < days &&
              (en
                ? ` · Usage and weather known for ${count(samples.length)} out of ${days}`
                : ` · Consommation et météo connues pour ${count(samples.length)} sur ${days}`)}
          </p>
          <Plot
            points={points}
            max={max}
            unit="kWh"
            scatter
            ticks={Array.from({ length: 5 }, (_, i) => ({ x: i / 4, text: min + step * i + '°C' }))}
          >
            {points.map((p, i) => (
              <i key={i} style={{ left: p.x * 100 + '%', bottom: p.y * 100 + '%' }} />
            ))}
          </Plot>
        </>
      )}
    </section>
  )
}
