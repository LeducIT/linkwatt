import { useState, type ReactNode } from 'react'
import { addDays, dayBounds, parisClock, parisOffsetMinutes } from '../../domain/dates'
import { pearson } from '../../domain/stats'
import type { Bucket } from '../../domain/tariff'
import { State, useLocale } from './common'
import { clampStart, hourly, readings, through, useData, type Summary } from './data'
import { clock, hourTick } from './format'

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
  const { en, kwh, number, eur } = useLocale()
  const parts = useSplit(s)
  const total = s.totalWh ?? 0
  const [active, setActive] = useState<Part['key']>()
  const selection = parts.find((p) => p.key === active)
  let offset = 0
  return (
    <section className="card split">
      <h2>{en ? 'Tariff breakdown' : 'Répartition tarifaire'}</h2>
      {!total ? (
        <State>{en ? 'No usage to split.' : 'Aucune énergie à répartir.'}</State>
      ) : (
        <>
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

function ceiling(max: number) {
  if (max <= 0) return 1
  const factor = 10 ** Math.floor(Math.log10(max / 4))
  return Math.ceil(max / (4 * factor)) * 4 * factor
}

type Point = { x: number; y: number; label: string }
function Plot({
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
          <div className="guide" style={{ left: point.x * 100 + '%', bottom: point.y * 100 + '%' }} />
          <div
            className="tip"
            style={{
              left: `clamp(78px, ${point.x * 100}%, 100% - 78px)`,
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

export function Consumption({ summary: s }: { summary: Summary }) {
  const { en, date, number, eur, kwh } = useLocale()
  const [money, setMoney] = useState(false)
  const parts = useSplit(s)
  const day = s.period === 'day'
  const year = s.period === 'year'
  const unit = money ? '€' : day ? 'kW' : 'kWh'
  const intervals = s.intervals ?? []
  const { start, end } = dayBounds(s.start)
  const values = day
    ? intervals.map((i) => (money ? i.eur : (i.wh * 60) / i.minutes / 1000))
    : s.series.map((row) =>
        money ? row.cost.totalEur : row.totalWh === null ? null : row.totalWh / 1000,
      )
  const max = ceiling(Math.max(...values.map((v) => v ?? 0)))
  const points: Point[] = []
  const ticks: { x: number; text: string }[] = []
  let graphic: ReactNode
  if (day) {
    const x = (utc: number) => (utc - start) / (end - start)
    for (let t = start; t < end - 3600; t += 4 * 3600)
      ticks.push({ x: x(t), text: hourTick(Math.floor(parisClock(t).minute / 60)) })
    ticks.push({ x: 1, text: hourTick(24) })
    const paths: { line: string; area: string }[] = []
    let segment = ''
    let first = 0
    intervals.forEach((v, i) => {
      const value = values[i]
      if (value === null) return
      const left = x(v.startUtc),
        right = x(v.startUtc + v.minutes * 60)
      const y = value / max
      const time =
        clock(parisClock(v.startUtc).minute) +
        (end - start === 90000 ? ' UTC+' + parisOffsetMinutes(v.startUtc * 1000) / 60 : '')
      points.push({
        x: (left + right) / 2,
        y,
        label: `${time} · ${v.minutes} min\n${number((v.wh * 60) / v.minutes / 1000, 2)} kW · ${eur(v.eur)}`,
      })
      if (!segment) {
        first = left
        segment = `M${left * 1000},${100 - y * 100}`
      }
      segment += ` L${(left + right) * 500},${100 - y * 100}`
      if (values[i + 1] == null || intervals[i + 1]?.startUtc !== v.startUtc + v.minutes * 60) {
        segment += ` L${right * 1000},${100 - y * 100}`
        paths.push({ line: segment, area: segment + ` L${right * 1000},100 L${first * 1000},100Z` })
        segment = ''
      }
    })
    graphic = (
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
    )
  } else {
    graphic = (
      <div className="bars">
        {s.series.map((row, i) => {
          const value = values[i]
          const x = (i + 0.5) / values.length
          const label = date(
            row.start,
            year ? { month: 'long' } : { day: 'numeric', month: 'short', weekday: 'short' },
          )
          if (i % Math.ceil(values.length / (year ? 12 : 9)) === 0)
            ticks.push({
              x,
              text: year
                ? date(row.start, { month: 'short' }).replace('.', '')
                : s.period === 'week'
                  ? label.slice(0, 3)
                  : row.start.slice(8),
            })
          if (value !== null)
            points.push({
              x,
              y: value / max,
              label: `${label}\n${row.cost.lowerBound ? '≥ ' : ''}${kwh(row.totalWh)} · ${eur(row.cost.totalEur)}`,
            })
          return (
            <div className="slot" key={row.start}>
              <div className="bar" style={{ height: ((value ?? 0) / max) * 100 + '%' }}>
                {money ? (
                  <div style={{ flex: 1, background: 'var(--green)' }} />
                ) : (
                  parts.map((p) => (
                    <div
                      key={p.key}
                      style={{
                        background: p.color,
                        flex: p.key === 'unknown' ? row.cost.unpricedWh : (row.buckets[p.key]?.wh ?? 0),
                      }}
                    />
                  ))
                )}
              </div>
            </div>
          )
        })}
      </div>
    )
  }
  const heading = {
    day: en ? 'Load curve' : 'Courbe de charge',
    month: en ? 'Daily usage' : 'Consommation quotidienne',
    week: en ? 'Daily usage' : 'Consommation quotidienne',
    year: en ? 'Monthly usage' : 'Consommation mensuelle',
  }
  const legend = day
    ? (money
        ? en
          ? 'Energy per interval'
          : 'Énergie par intervalle'
        : en
          ? 'Mean per interval'
          : 'Moyenne par intervalle') + (en ? ' · Paris time' : ' · Heure de Paris')
    : money
      ? en
        ? 'Includes subscription'
        : 'Abonnement inclus'
      : null
  return (
    <section className="card consumption">
      <div className="row">
        <h2>{heading[s.period]}</h2>
        <div className="segment units">
          {[false, true].map((m) => (
            <button key={String(m)} aria-pressed={money === m} onClick={() => setMoney(m)}>
              {m ? '€' : day ? 'kW' : 'kWh'}
            </button>
          ))}
        </div>
      </div>
      {points.length ? (
        <Plot key={unit} points={points} max={max} ticks={ticks} unit={unit}>
          {graphic}
        </Plot>
      ) : (
        <State>
          {money
            ? en
              ? 'No prices available.'
              : 'Prix indisponibles.'
            : en
              ? 'No intervals available.'
              : 'Courbe de charge indisponible.'}
        </State>
      )}
      <div className="legend">
        {legend ??
          parts.map((p) => (
            <span key={p.key}>
              <i style={{ background: p.color }} />
              {p.name}
            </span>
          ))}
      </div>
    </section>
  )
}

export function Heatmap({ summary: s }: { summary: Summary }) {
  const { en, date, number } = useLocale()
  const to = through(s.endExclusive)
  const from = clampStart(s.period === 'day' ? addDays(to, -6) : s.start)
  const { data, error } = useData(from + to, (signal) => readings('intervals', from, to, signal))
  const grid = hourly(data ?? [], from, to)
  const max = Math.max(...grid.flatMap((row) => row.hours.map((v) => v ?? 0)), 0.01)
  const [cell, setCell] = useState<number>()
  const row = cell === undefined ? undefined : grid[Math.floor(cell / 24)]
  const h = (cell ?? 0) % 24
  const hour = row?.hours[h]
  const label = row
    ? date(row.date) + ' · ' + clock(h * 60) + ' · ' + number(hour, 3) + (hour == null ? '' : ' kWh')
    : null
  return (
    <section className="card heat">
      <h2>{en ? 'Hourly usage' : 'Consommation horaire'}</h2>
      <p>
        {date(from)} – {date(to)} · Europe/Paris
      </p>
      {!data ? (
        <State error={error} />
      ) : !data.length ? (
        <State>{en ? 'No hourly data.' : 'Aucun relevé horaire.'}</State>
      ) : (
        <>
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
                    className={cell === j * 24 + i ? 'chosen' : ''}
                    onPointerEnter={() => setCell(j * 24 + i)}
                    onPointerDown={() => setCell(j * 24 + i)}
                    style={{
                      background:
                        v === null
                          ? 'var(--line)'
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
  const { en, number, date, kwh } = useLocale()
  const to = through(s.endExclusive)
  const from = clampStart(s.period === 'day' ? addDays(to, -29) : s.start)
  const { data, error } = useData(from + to, (signal) => readings('days', from, to, signal))
  const samples = (data ?? []).flatMap((d) =>
    d.wh !== null && d.tmean !== null && d.whole
      ? [{ temp: d.tmean, kwh: d.wh / 1000, date: d.date }]
      : [],
  )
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
  return (
    <section className="card weather">
      <h2>{en ? 'Temperature and usage' : 'Température et consommation'}</h2>
      {!data ? (
        <State error={error} />
      ) : !points.length ? (
        <State>
          {en
            ? 'No daily usage paired with weather data.'
            : 'Aucune journée avec consommation et météo disponibles.'}
        </State>
      ) : (
        <>
          <p>
            {date(from)} – {date(to)} · {en ? 'Correlation' : 'Corrélation'}{' '}
            {number(pearson(temps, energy), 2)}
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
