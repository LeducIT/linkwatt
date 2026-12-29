import { useEffect, useRef, useState } from 'react'
import { addDays, parisToday } from '../../domain/dates'
import { periodKinds, periodRange, type PeriodKind } from '../../domain/periods'
import { Icon, Language, useLocale, useMedia } from './common'
import { clampStart, through } from './data'
import { Export } from './Export'
import { Overview } from './Overview'
import { Settings } from './Settings'
import './dashboard.css'

function Dashboard({ toggle }: { toggle: () => void }) {
  const { en, period } = useLocale()
  const settings = /^\/app\/settings\/?$/.test(location.pathname)
  const today = parisToday()
  const [kind, setKind] = useState<PeriodKind>('month')
  const [date, setDate] = useState(addDays(today, -1))
  // Without an explicit choice, the theme keeps following the operating system.
  const osDark = useMedia('(prefers-color-scheme: dark)')
  const [theme, setTheme] = useState<string | undefined>(localStorage.theme)
  const dark = theme ? theme === 'dark' : osDark
  // Same breakpoint as dashboard.css. The DOM follows the visual order at every width.
  const wide = useMedia('(min-width: 740px)')
  const [download, setDownload] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const { start, endExclusive } = periodRange(kind, date)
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
                  <button key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>
                    {names[i]}
                  </button>
                ))}
              </div>
              <div className="picker">
                <button
                  disabled={start <= '2000-01-01'}
                  aria-label={en ? 'Previous period' : 'Période précédente'}
                  onClick={() => setDate(addDays(start, -1))}
                >
                  <Icon name="prev" />
                </button>
                <label>
                  <Icon name="calendar" />
                  {period(kind, start)}
                  <input
                    ref={picker}
                    type="date"
                    min="2000-01-01"
                    max={today}
                    aria-label={en ? 'Choose date' : 'Choisir une date'}
                    value={date}
                    onClick={() => picker.current?.showPicker?.()}
                    onChange={(e) => {
                      if (e.target.value && e.target.validity.valid) setDate(e.target.value)
                    }}
                  />
                </label>
                <button
                  disabled={endExclusive > today}
                  aria-label={en ? 'Next period' : 'Période suivante'}
                  onClick={() => setDate(endExclusive)}
                >
                  <Icon name="next" />
                </button>
              </div>
            </>
          )}
        </div>
        {settings ? <Settings /> : <Overview query={`period=${kind}&date=${date}`} />}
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
