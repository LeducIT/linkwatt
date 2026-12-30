import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Availability } from '../../domain/availability'
import { addDays, parisToday } from '../../domain/dates'
import { periodKinds, periodRange, type PeriodKind } from '../../domain/periods'
import { Billing } from './Billing'
import { CalendarButton, Icon, Language, useLocale, useMedia } from './common'
import { api, clampStart, through, useData } from './data'
import { Export } from './Export'
import { latestReading } from './Notice'
import { Overview } from './Overview'
import { Settings } from './Settings'
import './dashboard.css'

function Dashboard({ toggle }: { toggle: () => void }) {
  const { en, period } = useLocale()
  const settings = /^\/app\/settings\/?$/.test(location.pathname)
  const today = parisToday()
  const [kind, setKind] = useState<PeriodKind>('month')
  const [date, setDate] = useState(addDays(today, -1))
  /** The dashboard opened on older data than yesterday's. */
  const [moved, setMoved] = useState(false)
  // Without an explicit choice, the theme keeps following the operating system.
  const osDark = useMedia('(prefers-color-scheme: dark)')
  const [theme, setTheme] = useState<string | undefined>(localStorage.theme)
  const dark = theme ? theme === 'dark' : osDark
  // Same breakpoint as dashboard.css. The DOM follows the visual order at every width.
  const wide = useMedia('(min-width: 740px)')
  const [download, setDownload] = useState(false)
  const { start, endExclusive } = periodRange(kind, date)
  // Named after the period, so that another day of the same one loads nothing.
  const query = `period=${kind}&date=${clampStart(start)}`
  const { data: found, error: unknown } = useData(settings ? null : query, (signal) =>
    api<Availability>('availability?' + query, { signal }),
  )
  // The stored range holds for every period: it stays while the next one loads.
  const [range, setRange] = useState<{ first: string | null; last: string | null }>()
  const opened = useRef(false)
  // Before painting, so that an empty recent period never shows before the latest data.
  useLayoutEffect(() => {
    if (!found) return
    const { first, last } = found
    setRange({ first, last })
    // Yesterday is only a guess: open on the latest readings instead when they are older.
    const latest = opened.current ? last : latestReading(found)
    const day = latest !== null && date > latest ? latest : first !== null && date < first ? first : date
    if (!opened.current && periodRange(kind, day).start !== start) setMoved(true)
    opened.current = true
    if (day !== date) setDate(day)
  }, [found])
  const first = range?.first ?? '2000-01-01'
  const last = range?.last ?? today
  const empty = range?.first === null
  function show(kind: PeriodKind, date: string) {
    opened.current = true
    setMoved(false)
    setKind(kind)
    setDate(date)
  }
  const names = en ? ['Day', 'Week', 'Month', 'Year'] : ['Jour', 'Semaine', 'Mois', 'Année']
  const title = settings ? (en ? 'Settings' : 'Réglages') : en ? 'My consumption' : 'Ma consommation'
  useEffect(() => {
    document.documentElement.lang = en ? 'en' : 'fr'
    document.title = title + ' · Linkwatt'
    // An attribute, not an inline color-scheme: the build lowers light-dark() and only
    // switches it for color-scheme rules declared in the stylesheet.
    if (theme) document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    else delete document.documentElement.dataset.theme
  }, [dark, theme, en, title])
  const themeLabel = dark ? (en ? 'Light mode' : 'Mode clair') : en ? 'Dark mode' : 'Mode sombre'
  const nav = (
    <nav key="nav">
      <a href="/app" aria-current={!settings ? 'page' : undefined}>
        <Icon name="grid" />
        {en ? 'Overview' : 'Vue d’ensemble'}
      </a>
      <a href="/app/settings" aria-current={settings ? 'page' : undefined}>
        <Icon name="settings" />
        {en ? 'Settings' : 'Réglages'}
      </a>
    </nav>
  )
  const tools = (
    <div key="tools" className="tools">
      <button onClick={toggle} aria-label={en ? 'FR, Français' : 'EN, English'}>
        <Icon name="globe" />
        {en ? 'FR' : 'EN'}
      </button>
      <button
        onClick={() => {
          localStorage.theme = dark ? 'light' : 'dark'
          setTheme(localStorage.theme)
        }}
        title={themeLabel}
        aria-label={themeLabel}
      >
        <Icon name={dark ? 'sun' : 'moon'} />
      </button>
      <button
        className="primary"
        onClick={() => setDownload(true)}
        aria-label={en ? 'Export CSV' : 'Exporter en CSV'}
      >
        <Icon name="download" />
        <span>{en ? 'Export' : 'Exporter'}</span>
      </button>
    </div>
  )
  return (
    <>
      <header>
        <div className="wrap">
          <a className="brand" href="/app">
            <span>
              <Icon name="bolt" />
            </span>
            Linkwatt
          </a>
          {wide ? [nav, tools] : [tools, nav]}
        </div>
      </header>
      <main className="wrap">
        <div className="toolbar">
          <h1>{title}</h1>
          {!settings && (
            <>
              <div className="segment periods">
                {periodKinds.map((value, i) => (
                  <button key={value} aria-pressed={kind === value} onClick={() => show(value, date)}>
                    {names[i]}
                  </button>
                ))}
              </div>
              <div className="picker">
                <button
                  disabled={empty || start <= first}
                  aria-label={en ? 'Previous period' : 'Période précédente'}
                  onClick={() => show(kind, addDays(start, -1))}
                >
                  <Icon name="prev" />
                </button>
                <CalendarButton
                  min={first}
                  max={last}
                  value={date}
                  disabled={empty}
                  onPick={(day) => show(kind, day)}
                >
                  <Icon name="calendar" />
                  <span className="sr-only">{en ? 'Choose date, ' : 'Choisir une date, '}</span>
                  {period(kind, start)}
                </CalendarButton>
                <button
                  disabled={empty || endExclusive > last}
                  aria-label={en ? 'Next period' : 'Période suivante'}
                  onClick={() => show(kind, endExclusive)}
                >
                  <Icon name="next" />
                </button>
              </div>
            </>
          )}
        </div>
        {settings ? (
          <Settings />
        ) : (
          <>
            <Overview
              kind={kind}
              query={query}
              found={found}
              ready={found !== undefined || unknown === true}
              moved={moved}
              show={show}
            />
            {/* It has its own period, whichever one is shown above. */}
            <Billing />
          </>
        )}
      </main>
      {download && (
        <Export from={clampStart(start)} to={through(endExclusive)} close={() => setDownload(false)} />
      )}
    </>
  )
}
export default function App() {
  const [en, setEn] = useState(localStorage.language === 'en')
  return (
    <Language.Provider value={en}>
      <Dashboard
        toggle={() => {
          localStorage.language = en ? 'fr' : 'en'
          setEn(!en)
        }}
      />
    </Language.Provider>
  )
}
