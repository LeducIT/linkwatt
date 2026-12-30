import type { ReactNode } from 'react'
import type { Availability, MissingDays } from '../../domain/availability'
import { dayBounds } from '../../domain/dates'
import type { PeriodKind } from '../../domain/periods'
import { Icon, useLocale } from './common'
import { knownDays, type Summary } from './data'

type Locale = ReturnType<typeof useLocale>
export type Show = (kind: PeriodKind, date: string) => void

/** Why the period has no total cost, in a few words. Null when it has one. */
export function priceGap(s: Summary, from: string | null | undefined, { en, count, fullDate }: Locale) {
  if (s.cost.totalEur !== null) return null
  const c = s.completeness
  if (c.noTariffDays > 0) {
    if (from && from > s.start)
      return en ? `No tariff before ${fullDate(from)}` : `Aucun tarif avant le ${fullDate(from)}`
    return en ? 'No tariff on record' : 'Aucun tarif enregistré'
  }
  const days = (n: number) => (s.period === 'day' ? '' : ` (${count(n)})`)
  if (c.noColorDays > 0)
    return (en ? 'Unknown Tempo colour' : 'Couleur Tempo inconnue') + days(c.noColorDays)
  if (c.noPriceDays > 0)
    return (en ? 'Price missing from the tariff' : 'Prix manquant dans le tarif') + days(c.noPriceDays)
  return en ? 'No consumption to price' : 'Aucune consommation à chiffrer'
}

/** What is known of the energy and of its load curve. */
function coverage(
  s: Summary,
  found: Availability | undefined,
  { en, count, fullDate, duration }: Locale,
) {
  const c = s.completeness
  const lines: string[] = []
  const known = knownDays(s)
  const firstCurve = found?.stored.loadCurve.first ?? null
  const beforeCurve = firstCurve !== null && s.start < firstCurve

  if (s.period === 'day') {
    const covered = (s.intervals ?? []).reduce((sum, { minutes }) => sum + minutes, 0)
    const { start, end } = dayBounds(s.start)
    const expected = (end - start) / 60
    if (c.staleDays > 0)
      lines.push(
        en
          ? 'New readings of this day are still being processed.'
          : 'De nouveaux relevés de cette journée sont en cours de traitement.',
      )
    if (!known && !covered)
      lines.push(
        en ? 'No consumption reading for this day.' : 'Aucun relevé de consommation ce jour-là.',
      )
    else if (!covered)
      lines.push(
        beforeCurve
          ? en
            ? `Only the total of this day is known. Hourly detail is not available before ${fullDate(firstCurve)}.`
            : `Seul le total de cette journée est connu. Détail horaire indisponible avant le ${fullDate(firstCurve)}.`
          : en
            ? 'Only the total of this day is known, without its hourly detail.'
            : 'Seul le total de cette journée est connu, sans son détail horaire.',
      )
    else if (covered < expected) {
      const share = `${duration(covered)} ${en ? 'of' : 'sur'} ${duration(expected)}`
      lines.push(
        en ? `Load curve available for ${share}.` : `Courbe de charge disponible pour ${share}.`,
      )
      if (s.inProgress) lines.push(en ? 'The day is not over.' : 'La journée n’est pas terminée.')
      if (c.partialDays > 0)
        lines.push(
          en
            ? 'There is no daily total: the energy and the cost shown are minimums.'
            : 'Il n’y a pas de total journalier : l’énergie et le coût affichés sont des minimums.',
        )
      else if (known)
        lines.push(
          en
            ? 'The total comes from the daily reading and covers the whole day.'
            : 'Le total vient du relevé journalier et couvre toute la journée.',
        )
    }
    return lines
  }

  if (!known)
    lines.push(
      en ? 'No consumption reading for this period.' : 'Aucun relevé de consommation sur cette période.',
    )
  else if (c.partialDays + c.missingDays > 0) {
    const partial = c.partialDays
      ? en
        ? `, ${count(c.partialDays)} of them only in part`
        : `, dont ${count(c.partialDays)} en partie seulement`
      : ''
    lines.push(
      en
        ? `Data available for ${count(known)} out of ${c.elapsedDays}${partial}. Totals are minimums.`
        : `Données disponibles pour ${count(known)} sur ${c.elapsedDays}${partial}. Les totaux sont des minimums.`,
    )
  }
  if (c.dailyOnlyDays > 0) {
    const all = c.dailyOnlyDays === known
    const what = all
      ? en
        ? 'Only daily totals are known'
        : 'Seuls les totaux journaliers sont connus'
      : en
        ? `Only the daily total is known for ${count(c.dailyOnlyDays)}`
        : `Seul le total journalier est connu pour ${count(c.dailyOnlyDays)}`
    lines.push(
      what +
        '.' +
        (beforeCurve
          ? en
            ? ` Hourly detail is not available before ${fullDate(firstCurve)}.`
            : ` Détail horaire indisponible avant le ${fullDate(firstCurve)}.`
          : ''),
    )
  }
  if (c.partlyDetailedDays > 0)
    lines.push(
      en
        ? `The hourly detail is incomplete for ${count(c.partlyDetailedDays)}.`
        : `Le détail horaire est incomplet pour ${count(c.partlyDetailedDays)}.`,
    )
  if (c.staleDays > 0)
    lines.push(
      en
        ? `New readings are still being processed for ${count(c.staleDays)}.`
        : `De nouveaux relevés sont en cours de traitement pour ${count(c.staleDays)}.`,
    )
  return lines
}

function money(s: Summary, found: Availability | undefined, locale: Locale) {
  const { en, count } = locale
  const c = s.completeness
  const lines: string[] = []
  if (c.splitEstimated) {
    const days = s.period === 'day' ? '' : (en ? ' for ' : ' pour ') + count(c.splitEstimatedDays)
    const priced = s.cost.totalEur !== null
    lines.push(
      en
        ? `The tariff breakdown${priced ? ' and the cost are' : ' is'} estimated${days}, assuming an even use of electricity through the day.`
        : `La répartition tarifaire ${priced ? 'et le coût sont estimés' : 'est estimée'}${days}, en supposant une consommation régulière toute la journée.`,
    )
  }
  const gap = s.totalWh === null ? null : priceGap(s, found?.tariffFrom, locale)
  if (gap)
    lines.push(gap + (en ? ': the total cost is unavailable.' : ' : le coût total est indisponible.'))
  return lines
}

const datasets = ['energy', 'loadCurve', 'maxPower'] as const

/** What the collection knows about the missing days. Says nothing when it knows nothing. */
export function collectionNotes(found: Availability | undefined, { en, count }: Locale) {
  if (!found) return []
  const { status, failing, missing } = found.collection
  const names = en
    ? { energy: 'consumption', loadCurve: 'hourly detail', maxPower: 'peak power' }
    : { energy: 'consommation', loadCurve: 'détail horaire', maxPower: 'puissance maximale' }
  const stopped = {
    paused: en ? 'Retrieval is paused' : 'Récupération en pause',
    blocked: en
      ? 'Retrieval is suspended after a refusal by Conso API'
      : 'Récupération suspendue après un refus de Conso API',
    silent: en ? 'The collector has stopped reporting' : 'Le collecteur ne donne plus de nouvelles',
    active: '',
    off: '',
  }[status]
  const texts: [keyof MissingDays, string][] = [
    [
      'recent',
      en ? 'Enedis may still publish the latest days' : 'Enedis peut encore publier les derniers jours',
    ],
    ['pending', en ? 'History is being retrieved' : 'Historique en cours de récupération'],
    [
      'retrying',
      en
        ? 'Already requested, and will be requested again'
        : 'Déjà demandé, une nouvelle tentative est prévue',
    ],
    ['stopped', stopped],
    ['tooOld', en ? 'No longer kept by Enedis' : 'Plus conservé par Enedis'],
    ['noData', en ? 'Enedis has no data' : 'Enedis n’a pas de données'],
  ]
  const lines = texts.flatMap(([state, text]) => {
    const parts = datasets.flatMap((name) => {
      const days = missing[name][state]
      if (!days) return []
      return names[name] + (found.period === 'day' ? '' : ` (${count(days)})`)
    })
    return parts.length ? [`${text}${en ? ':' : ' :'} ${parts.join(', ')}.`] : []
  })
  const waiting = datasets.some(
    (name) => missing[name].pending + missing[name].retrying + missing[name].recent,
  )
  if (failing && waiting)
    lines.push(
      en
        ? 'The last attempt failed. Another one will follow.'
        : 'La dernière tentative a échoué. Une autre suivra.',
    )
  return lines
}

/** The one place that explains what a period lacks. Cards only carry short labels. */
export function Notice({
  summary,
  found,
  moved,
}: {
  summary: Summary
  found?: Availability
  /** The dashboard opened on an older period, for want of recent data. */
  moved: boolean
}) {
  const locale = useLocale()
  const { en, fullDate } = locale
  const lines = [
    ...coverage(summary, found, locale),
    ...money(summary, found, locale),
    ...collectionNotes(found, locale),
  ]
  const latest = moved && found ? latestReading(found) : null
  if (!lines.length && !latest) return null
  return (
    <section className="card notice">
      <h2>
        <Icon name="info" />
        {lines.length
          ? en
            ? 'Incomplete data'
            : 'Données incomplètes'
          : en
            ? 'Latest data'
            : 'Dernières données'}
      </h2>
      {latest && (
        <p>
          {en
            ? `The latest readings are from ${fullDate(latest)}.`
            : `Les derniers relevés datent du ${fullDate(latest)}.`}
        </p>
      )}
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </section>
  )
}

/** Last day with meter data. Temperatures alone do not make a day worth opening. */
export function latestReading({ stored, last }: Availability) {
  return (
    [stored.energy.last, stored.maxPower.last]
      .filter((day) => day !== null)
      .sort()
      .at(-1) ?? last
  )
}

export function Empty({ kind, found, show }: { kind: PeriodKind; found?: Availability; show: Show }) {
  const locale = useLocale()
  const { en, count, date, fullDate, period } = locale
  const none = found?.first === null
  const wider = found?.wider[0]
  const lines: ReactNode[] = []
  if (none)
    lines.push(
      en
        ? 'Consumption appears here once the first readings are collected or imported.'
        : 'La consommation s’affichera ici dès les premiers relevés collectés ou importés.',
    )
  else if (found?.stored.weather.days)
    lines.push(
      en
        ? 'Only temperatures are stored for these dates.'
        : 'Seules des températures sont enregistrées à ces dates.',
    )
  if (wider) {
    const name =
      wider.period === 'week'
        ? en
          ? 'The same week'
          : 'La même semaine'
        : wider.period === 'month'
          ? date(wider.date, { month: 'long', year: 'numeric' })
          : (en ? 'The year ' : 'L’année ') + wider.date.slice(0, 4)
    lines.push(
      en
        ? `${name} has data for ${count(wider.days)}.`
        : `${name} contient des données pour ${count(wider.days)}.`,
    )
  }
  const views = en
    ? { day: 'day', week: 'week', month: 'month', year: 'year' }
    : { day: 'le jour', week: 'la semaine', month: 'le mois', year: 'l’année' }
  return (
    <section className="card empty">
      <span className="badge-icon">
        <Icon name="bolt" />
      </span>
      <h2>
        {none
          ? en
            ? 'No data yet'
            : 'Aucune donnée pour le moment'
          : en
            ? 'No readings for this period'
            : 'Aucun relevé sur cette période'}
      </h2>
      {[...lines, ...collectionNotes(found, locale)].map((line, i) => (
        <p key={i}>{line}</p>
      ))}
      <div className="actions">
        {found?.wider.map((other) => (
          <button
            key={other.period + other.date}
            className={other === wider ? 'primary' : 'link'}
            onClick={() => show(other.period, other.date)}
          >
            {en ? `View the ${views[other.period]}` : `Voir ${views[other.period]}`}
            {other.period === 'month' && ` (${period('month', other.date)})`}
            {other.period === 'year' && ` (${other.date.slice(0, 4)})`}
          </button>
        ))}
        {found?.previous && (
          <button className="link" onClick={() => show(kind, found.previous!)}>
            <Icon name="prev" />
            {en ? 'Earlier data: ' : 'Données précédentes : '}
            {fullDate(found.previous)}
          </button>
        )}
        {found?.next && (
          <button className="link" onClick={() => show(kind, found.next!)}>
            {en ? 'Later data: ' : 'Données suivantes : '}
            {fullDate(found.next)}
            <Icon name="next" />
          </button>
        )}
        {(!found || none) && (
          <a className="primary" href="/app/settings">
            {en ? 'Open settings' : 'Ouvrir les réglages'}
          </a>
        )}
      </div>
    </section>
  )
}
