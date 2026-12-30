import { useState, type FormEvent } from 'react'
import { parisToday } from '../../domain/dates'
import { priceBands, type Coordinates, type DashboardSettings } from '../../domain/dashboard'
import {
  tariffAt,
  tariffKinds,
  type MinuteRange,
  type Tariff,
  type TariffKind,
} from '../../domain/tariff'
import { DateInput, Icon, State, useLocale } from './common'
import { api, useData } from './data'
import { clock, clockPattern, numericDate, parseClock } from './format'

const path = 'settings/dashboard'
function save(change: object) {
  return api(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
  })
}
// Off-peak hours are edited as text, so that they read on a 24-hour clock in every browser.
function asText(ranges: MinuteRange[]) {
  return ranges.map(({ start, end }) => ({ start: clock(start), end: clock(end) }))
}
function Contract({ initial }: { initial: Tariff[] }) {
  const { en, band } = useLocale()
  const [tariffs, setTariffs] = useState(initial)
  const [version, setVersion] = useState(
    tariffAt(initial, parisToday())?.validFrom ?? initial.at(-1)?.validFrom ?? '',
  )
  const existing = tariffs.find((t) => t.validFrom === version)
  const source = existing ?? tariffs.at(-1)
  const [kind, setKind] = useState<TariffKind>(source?.kind ?? 'base')
  const [ranges, setRanges] = useState(asText(source?.offPeak ?? []))
  const [status, setStatus] = useState('')
  const busy = status === 'pending' || status === 'refresh'
  const labels = { base: 'Base', hphc: 'HP/HC', tempo: 'Tempo' }
  function select(date: string, items = tariffs) {
    const t = items.find((t) => t.validFrom === date) ?? items.at(-1)
    setVersion(date)
    setKind(t?.kind ?? 'base')
    setRanges(asText(t?.offPeak ?? []))
    setStatus('')
  }
  async function refresh() {
    setStatus('refresh')
    try {
      // One bounded D1 rollup batch per Worker invocation.
      let remaining
      do {
        const batch = await api<{ refreshed: number }>(path + '/refresh', { method: 'POST' })
        remaining = batch.refreshed > 0
      } while (remaining)
      setStatus('saved')
    } catch {
      setStatus('retry')
    }
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const validFrom = String(form.get('validFrom'))
    if (!existing && tariffs.some((t) => t.validFrom === validFrom)) return setStatus('duplicate')
    const change: Partial<Tariff> = { validFrom }
    if (kind !== existing?.kind) change.kind = kind
    for (const field of ['subscribedKva', 'subscriptionEurMonth'] as const) {
      const value = Number(form.get(field))
      if (value !== existing?.[field]) change[field] = value
    }
    const prices: Tariff['prices'] = {}
    for (const key of priceBands[kind]) {
      const value = Number(form.get(key))
      if (value !== existing?.prices[key]) prices[key] = value
    }
    if (Object.keys(prices).length) change.prices = prices
    if (kind === 'hphc') {
      const ends = form.getAll('end')
      const offPeak = form
        .getAll('start')
        .map((v, i) => ({ start: parseClock(String(v))!, end: parseClock(String(ends[i]))! }))
      if (JSON.stringify(offPeak) !== JSON.stringify(existing?.offPeak)) change.offPeak = offPeak
    }
    setStatus('pending')
    try {
      await save({ tariff: change })
    } catch (error) {
      return setStatus(error instanceof Error && error.message === '400' ? 'invalid' : 'failed')
    }
    // The write succeeded. A failed reload must neither hide that nor skip the recalculation,
    // so the version merged here stands in for the server's copy.
    const merged = {
      offPeak: [],
      ...existing,
      ...change,
      prices: { ...existing?.prices, ...change.prices },
    } as Tariff
    let items = [...tariffs.filter((t) => t.validFrom !== validFrom), merged].sort((a, b) =>
      a.validFrom.localeCompare(b.validFrom),
    )
    try {
      items = (await api<DashboardSettings>(path)).tariffs
    } catch {
      // Keep the merged list.
    }
    setTariffs(items)
    select(validFrom, items)
    await refresh()
  }
  const messages: Record<string, string> = {
    saved: en ? 'Saved.' : 'Modifications enregistrées.',
    invalid: en
      ? 'Check prices and non-overlapping hours, then retry.'
      : 'Vérifiez les tarifs et les plages sans chevauchement, puis réessayez.',
    failed: en ? 'Save failed. Try again.' : 'Échec de l’enregistrement. Réessayez.',
    duplicate: en
      ? 'Select the existing version for this date.'
      : 'Sélectionnez la version existante à cette date.',
    refresh: en ? 'Updating daily totals…' : 'Recalcul des journées…',
    pending: '…',
  }
  const slots = ranges.length ? ranges : [{ start: '22:00', end: '06:00' }]
  const setSlot = (i: number, field: 'start' | 'end', value: string) =>
    setRanges(slots.map((r, j) => (i === j ? { ...r, [field]: value } : r)))
  return (
    <section className="card contract">
      <h2>{en ? 'Electricity contract' : 'Contrat d’électricité'}</h2>
      <p>
        {en
          ? 'Add a version for a new price or power. Existing dates edit that version only.'
          : 'Ajoutez une version à chaque changement de prix ou de puissance. Une correction ne concerne que la version sélectionnée.'}
      </p>
      <form onSubmit={submit} onInput={() => setStatus('')}>
        <fieldset disabled={busy}>
          {tariffs.length > 0 && (
            <label>
              {en ? 'Version' : 'Version tarifaire'}
              <select value={version} onChange={(e) => select(e.target.value)}>
                {[...tariffs].reverse().map((t) => (
                  <option key={t.validFrom} value={t.validFrom}>
                    {numericDate(t.validFrom)} · {labels[t.kind]} · {t.subscribedKva} kVA
                  </option>
                ))}
                <option value="">{en ? '+ New version' : '+ Nouvelle version'}</option>
              </select>
            </label>
          )}
          <div className="fields" key={version}>
            <label>
              {en ? 'Effective from' : 'Date d’effet'}
              <DateInput
                name="validFrom"
                readOnly={!!existing}
                defaultValue={version || (!tariffs.length ? parisToday() : '')}
              />
            </label>
            <label>
              {en ? 'Tariff' : 'Option tarifaire'}
              <select value={kind} onChange={(e) => setKind(e.target.value as TariffKind)}>
                {tariffKinds.map((k) => (
                  <option key={k} value={k}>
                    {labels[k]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {en ? 'Power (kVA)' : 'Puissance (kVA)'}
              <input
                type="number"
                step="any"
                min="0.001"
                required
                name="subscribedKva"
                defaultValue={source?.subscribedKva}
              />
            </label>
            <label>
              {en ? 'Monthly fee (€)' : 'Abonnement (€/mois)'}
              <input
                type="number"
                step="any"
                min="0"
                required
                name="subscriptionEurMonth"
                defaultValue={source?.subscriptionEurMonth}
              />
            </label>
            {priceBands[kind].map((key) => (
              <label key={key}>
                {band[key]} (€/kWh)
                <input
                  required
                  type="number"
                  step="any"
                  min="0"
                  name={key}
                  defaultValue={source?.prices[key]}
                />
              </label>
            ))}
          </div>
          {kind === 'tempo' && <p>{en ? 'Off-peak hours' : 'Heures creuses'} · 22:00 – 06:00</p>}
          {kind === 'hphc' && (
            <>
              <h3>{en ? 'Off-peak hours' : 'Plages d’heures creuses'}</h3>
              {slots.map((range, i) => (
                <div className="range" key={version + '-' + i}>
                  {(['start', 'end'] as const).map((field) => (
                    <label key={field}>
                      {field === 'start' ? (en ? 'From' : 'Début') : en ? 'Until' : 'Fin'}
                      <input
                        type="text"
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder="HH:MM"
                        title="HH:MM (00:00 – 23:59)"
                        pattern={clockPattern}
                        maxLength={5}
                        required
                        name={field}
                        value={range[field]}
                        onChange={(e) => setSlot(i, field, e.target.value)}
                        onBlur={() => {
                          const minute = parseClock(range[field])
                          if (minute !== null) setSlot(i, field, clock(minute))
                        }}
                      />
                    </label>
                  ))}
                  {slots.length > 1 && (
                    <button
                      type="button"
                      aria-label={en ? 'Remove range' : 'Supprimer la plage'}
                      onClick={() => setRanges(slots.filter((_, j) => i !== j))}
                    >
                      <Icon name="close" />
                    </button>
                  )}
                </div>
              ))}
              <button
                type="button"
                className="link"
                onClick={() => setRanges([...slots, { start: '12:00', end: '14:00' }])}
              >
                <Icon name="plus" />
                {en ? 'Add a range' : 'Ajouter une plage'}
              </button>
            </>
          )}
          <button className="primary">{en ? 'Save contract' : 'Enregistrer le contrat'}</button>
        </fieldset>
        <span role="status">{messages[status]}</span>
        {status === 'retry' && (
          <button type="button" className="link" onClick={refresh}>
            {en ? 'Saved. Resume recalculation' : 'Contrat enregistré. Reprendre le calcul'}
          </button>
        )}
      </form>
    </section>
  )
}

function Location({ initial }: { initial: Coordinates }) {
  const { en } = useLocale()
  const [saved, setSaved] = useState(initial)
  const [status, setStatus] = useState('')
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const weather: Partial<Coordinates> = {}
    for (const key of ['latitude', 'longitude'] as const) {
      const value = form.get(key) === '' ? null : Number(form.get(key))
      if (value !== saved[key]) weather[key] = value
    }
    setStatus('pending')
    try {
      if (Object.keys(weather).length) await save({ weather })
      setSaved({ ...saved, ...weather })
      setStatus('saved')
    } catch {
      setStatus('error')
    }
  }
  return (
    <section className="card">
      <h2>{en ? 'Local weather' : 'Météo locale'}</h2>
      <p>
        {en
          ? 'Approximate coordinates are enough for weather comparisons.'
          : 'Des coordonnées approximatives suffisent pour comparer météo et consommation.'}
      </p>
      <form onSubmit={submit} onInput={() => setStatus('')}>
        <fieldset disabled={status === 'pending'}>
          <div className="fields">
            {(['latitude', 'longitude'] as const).map((key, i) => (
              <label key={key}>
                {i ? 'Longitude' : 'Latitude'}
                <input
                  name={key}
                  type="number"
                  step="any"
                  min={i ? -180 : -90}
                  max={i ? 180 : 90}
                  defaultValue={initial[key] ?? ''}
                />
              </label>
            ))}
          </div>
          <button className="primary">{en ? 'Save coordinates' : 'Enregistrer les coordonnées'}</button>
        </fieldset>
        <span role="status">
          {status === 'saved'
            ? en
              ? 'Saved.'
              : 'Modifications enregistrées.'
            : status === 'error'
              ? en
                ? 'Save failed.'
                : 'Échec de l’enregistrement.'
              : null}
        </span>
      </form>
    </section>
  )
}

export function Settings() {
  const { en, dateTime } = useLocale()
  const { data, error } = useData(path, (signal) => api<DashboardSettings>(path, { signal }))
  if (!data) return <State error={error} />
  const jobStatus = {
    ok: en ? 'Synced' : 'À jour',
    idle: en ? 'Waiting' : 'En attente',
    error: en ? 'Error' : 'Erreur',
  }
  const names = {
    daily: en ? 'Daily totals' : 'Relevés journaliers',
    load_curve: en ? 'Load curve' : 'Courbe de charge',
    max_power: en ? 'Peak power' : 'Puissance max.',
    weather: en ? 'Weather' : 'Météo',
    tempo: 'Tempo',
  }
  return (
    <div className="settings">
      <Contract initial={data.tariffs} />
      <div>
        <Location initial={data.weather} />
        <section className="card">
          <h2>{en ? 'Sync status' : 'Synchronisation'}</h2>
          <p>{en ? 'Latest success · Paris time' : 'Dernier succès · Heure de Paris'}</p>
          {data.jobs.map((job) => (
            <div className="job" key={job.dataset}>
              <div>
                {names[job.dataset]}
                {job.lastSuccess && <p>{dateTime(job.lastSuccess)}</p>}
              </div>
              <span className={'pill ' + job.status}>{jobStatus[job.status]}</span>
            </div>
          ))}
        </section>
      </div>
    </div>
  )
}
