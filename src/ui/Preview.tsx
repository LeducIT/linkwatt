import { useState } from 'react'
import { Icon } from './Icon'

// Invented half-hour averages (kW) and daily totals (kWh), independent of the private dashboard.
const day = [
  0.54, 0.43, 0.48, 0.32, 0.37, 0.26, 0.33, 0.22, 0.29, 0.24, 0.37, 0.31, 0.59, 0.79, 1.61, 1.37, 2.1,
  1.28, 0.75, 0.94, 0.46, 0.41, 0.61, 0.51, 0.81, 1.38, 1.18, 1.61, 0.82, 0.47, 0.62, 0.52, 0.47, 0.64,
  0.51, 0.76, 1.44, 1.33, 2.68, 1.83, 2.15, 1.46, 0.82, 1.02, 0.57, 0.46, 0.59, 0.37,
]
const month = [
  13, 17, 19, 12, 23, 15, 14, 17, 21, 14, 19, 11, 16, 23, 20, 12, 20, 18, 19, 22, 16, 21, 19, 12, 14, 24,
  17, 15, 22.78, 20.05,
]
const examples = [
  { values: day, max: 3, peakShare: 64, change: 12, cost: 4.32 },
  { values: month.slice(-7), max: 30, peakShare: 59, change: 8, cost: 26.42 },
  { values: month, max: 30, peakShare: 62, change: 5, cost: 110.24 },
]

export function Preview({ en }: { en: boolean }) {
  const [period, setPeriod] = useState(0)
  const { values, max, peakShare, change, cost } = examples[period]
  const daily = period === 0
  const periods = en ? ['Day', 'Week', 'Month'] : ['Jour', 'Semaine', 'Mois']
  const labels = [
    ['0h', '4h', '8h', '12h', '16h', '20h', '24h'],
    en
      ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      : ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'],
    ['1', '5', '10', '15', '20', '25', '30'],
  ][period]
  const format = (n: number) => n.toFixed(2).replace('.', en ? '.' : ',')
  const total = values.reduce((sum, value) => sum + value, 0) / (daily ? 2 : 1)
  const unit = daily ? 'kW' : 'kWh'
  const peak = Math.max(...values)
  const peakIndex = values.indexOf(peak)
  const peakLabel = daily
    ? `${Math.floor(peakIndex / 2)}:${peakIndex % 2 ? '30' : '00'}`
    : period === 1
      ? labels[peakIndex]
      : peakIndex + 1
  const x = (i: number) => (i / (daily ? values.length : values.length - 1)) * 600
  const y = (v: number) => (1 - v / max) * 150
  const line =
    values
      .map((v, i) => {
        if (!i) return `M0 ${y(v)}`
        const mid = x(i - 0.5)
        return `C${mid} ${y(values[i - 1])} ${mid} ${y(v)} ${x(i)} ${y(v)}`
      })
      .join(' ') + (daily ? ' H600' : '')

  return (
    <section id="preview" className="preview" aria-labelledby="preview-title" tabIndex={-1}>
      <div className="preview-header">
        <h2 id="preview-title">
          <Icon name="chart" />
          {en ? 'Consumption' : 'Consommation'}
        </h2>
        <span className="sample">{en ? 'Sample data' : 'Données fictives'}</span>
        <div className="periods" role="group" aria-label={en ? 'Period' : 'Période'}>
          {periods.map((p, i) => (
            <button type="button" key={i} aria-pressed={i === period} onClick={() => setPeriod(i)}>
              {p}
            </button>
          ))}
        </div>
      </div>
      <div className="readings" aria-live="polite" aria-atomic="true">
        <div>
          <div className="total">
            <strong>
              {format(total)} <span>kWh</span>
            </strong>
            <span className="change">
              <Icon name="down" />
              <span className="sr-only">{en ? 'Down' : 'En baisse de'} </span>
              {change} %
            </span>
            <span>
              {en
                ? ['vs yesterday', 'vs last week', 'vs last month'][period]
                : ['vs hier', 'vs semaine passée', 'vs mois passé'][period]}
            </span>
          </div>
          <div
            className="plot"
            role="img"
            aria-label={`${periods[period]} · ${en ? 'Peak' : 'Pic'} · ${peakLabel} · ${format(peak)} ${unit}`}
          >
            {[3, 2, 1, 0].map((n) => (
              <span className="gridline" key={n}>
                {(n * max) / 3} {unit}
              </span>
            ))}
            <svg viewBox="0 0 600 150" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id="area" x2="0" y2="1">
                  <stop stopColor="currentColor" stopOpacity=".38" />
                  <stop offset="1" stopColor="currentColor" stopOpacity=".025" />
                </linearGradient>
              </defs>
              <path d={`${line} V150 H0Z`} fill="url(#area)" />
              <path
                d={line}
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <div className="peak" style={{ left: `${x(peakIndex) / 6}%`, top: `${y(peak) / 1.5}%` }}>
              {/* Anchored in proportion to its position, the label never leaves the plot. */}
              <span style={{ transform: `translateX(-${x(peakIndex) / 6}%)` }}>
                {peakLabel} · {format(peak)} {unit}
              </span>
            </div>
            <div className="axis">
              {labels.map((l) => (
                <span key={l}>{l}</span>
              ))}
            </div>
          </div>
        </div>
        <div className="breakdown">
          <div className="cost">
            <span>
              <Icon name="euro" />
              {en ? 'Estimated cost' : 'Coût estimé'}
            </span>
            <strong>{format(cost)} €</strong>
          </div>
          <div className="split">
            <div
              className="donut"
              aria-hidden="true"
              style={{ background: `conic-gradient(var(--curve) ${peakShare}%, var(--gold) 0)` }}
            />
            <div>
              <p>
                {en ? 'Peak hours' : 'Heures pleines'} <b>{peakShare} %</b>
              </p>
              <p>
                {en ? 'Off-peak hours' : 'Heures creuses'} <b>{100 - peakShare} %</b>
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
