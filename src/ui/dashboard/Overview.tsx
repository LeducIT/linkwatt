import type { ReactNode } from 'react'
import type { Availability } from '../../domain/availability'
import type { Forecast } from '../../domain/forecast'
import type { LikeForLike, PeriodKind } from '../../domain/periods'
import { Consumption, Heatmap, Split, Weather } from './Charts'
import { alerts, api, knownDays, lastKnowableDay, useData, type Summary } from './data'
import { Icon, State, useLocale, useMedia } from './common'
import { Empty, Notice, priceGap, type Show } from './Notice'

export function Metric({
  icon,
  title,
  value,
  unit,
  children,
  level = 2,
}: {
  icon: 'bolt' | 'euro' | 'peak' | 'moon' | 'trend' | 'calendar'
  title: string
  value: string | null
  unit: string
  children: ReactNode
  level?: 2 | 3
}) {
  const { number } = useLocale()
  const Heading = level === 3 ? 'h3' : 'h2'
  return (
    // `calendar` is already the class of the date picker.
    <section className={'card metric ' + (icon === 'calendar' ? 'debit' : icon)}>
      <Heading>
        <span className="badge-icon">
          <Icon name={icon} />
        </span>
        {title}
      </Heading>
      <strong>
        {value ?? number(null)} <small>{value === null ? '' : unit}</small>
      </strong>
      <div className="detail">{children}</div>
    </section>
  )
}

function Metrics({ summary: s, found }: { summary: Summary; found?: Availability }) {
  const locale = useLocale()
  const { en, number, eur, kwh, count } = locale
  const { previous, deltaWh, deltaEur, likeForLike } = s.comparison
  const c = s.completeness
  const day = s.period === 'day'
  const peak = s.maxPower
  const ratio = peak?.ratio
  const prefix = s.cost.lowerBound ? '≥ ' : ''
  const prior = {
    day: en ? 'previous day' : 'la veille',
    week: en ? 'previous week' : 'semaine préc.',
    month: en ? 'previous month' : 'mois préc.',
    year: en ? 'previous year' : 'année préc.',
  }[s.period]
  const estimate = <span className="pill warn">{en ? 'Estimate' : 'Estimation'}</span>
  const trend = (delta: number, before: number, amount: string) => {
    const percent = before > 0 ? Math.abs((100 * delta) / before) : null
    // The arrow is visual only; screen readers get the direction in words.
    const direction =
      delta > 0 ? (en ? 'Up' : 'En hausse de') : delta < 0 ? (en ? 'Down' : 'En baisse de') : 'Stable'
    return (
      <span className={'pill ' + (delta > 0 ? 'warn' : '')}>
        <span aria-hidden="true">{delta > 0 ? '↗' : delta < 0 ? '↘' : '='}</span>{' '}
        <span className="sr-only">{direction} </span>
        {percent === null ? amount : number(percent) + ' %'}
      </span>
    )
  }
  /** The totals when both periods are complete, else the days that are complete in both. */
  const change = (
    delta: number | null,
    before: number | null,
    match: LikeForLike | null,
    amount: (n: number) => string,
  ) => {
    if (delta !== null && before !== null)
      return (
        <>
          {trend(delta, before, amount(delta))} vs {prior}
        </>
      )
    if (match)
      return (
        <>
          {trend(match.current - match.previous, match.previous, amount(match.current - match.previous))}{' '}
          {en
            ? `per day vs ${prior}, over ${count(match.days)} complete in both`
            : `par jour vs ${prior}, sur ${count(match.days)} complets des deux côtés`}
        </>
      )
    if (!knownDays(previous))
      return en ? `No data to compare (${prior})` : `Rien à comparer (${prior} sans relevé)`
    if (previous.cost.lowerBound || s.cost.lowerBound)
      return en
        ? `Not compared: incomplete ${day ? 'day' : 'days'}`
        : `Non comparé : ${day ? 'jour incomplet' : 'jours incomplets'}`
    return en ? `Not compared: no price (${prior})` : `Non comparé : prix indisponible (${prior})`
  }
  const gap = priceGap(s, found?.tariffFrom, locale)
  const compareEstimated =
    deltaEur !== null
      ? c.splitEstimated || previous.completeness.splitEstimated
      : likeForLike.cost?.estimated
  const partly = (n: number) =>
    en ? `${count(n)} of ${c.elapsedDays}` : `${count(n)} sur ${c.elapsedDays}`
  return (
    <div className="metrics">
      <Metric
        title={en ? 'Consumption' : 'Consommation'}
        icon="bolt"
        value={s.totalWh === null ? null : prefix + number(s.totalWh / 1000, 2)}
        unit="kWh"
      >
        {s.totalWh === null ? (
          en ? (
            'No consumption reading'
          ) : (
            'Aucun relevé de consommation'
          )
        ) : (
          <span>{change(deltaWh, previous.totalWh, likeForLike.energy, kwh)}</span>
        )}
      </Metric>
      <Metric
        title={en ? 'Total cost' : 'Coût total'}
        icon="euro"
        value={s.cost.totalEur === null ? null : prefix + number(s.cost.totalEur, 2, 2)}
        unit="€"
      >
        {s.cost.totalEur === null ? (
          s.totalWh === null ? (
            en ? (
              'No consumption to price'
            ) : (
              'Aucune consommation à chiffrer'
            )
          ) : (
            gap
          )
        ) : (
          <>
            {c.splitEstimated && estimate}
            <span>
              {change(deltaEur, previous.cost.totalEur, likeForLike.cost, eur)}
              {!c.splitEstimated && compareEstimated && (en ? ' (estimate)' : ' (estimation)')}
            </span>
          </>
        )}
      </Metric>
      <Metric
        title={en ? 'Peak power' : 'Puissance max.'}
        icon="peak"
        value={peak ? number(peak.va / 1000, 2) : null}
        unit="kVA"
      >
        {!peak ? (
          en ? (
            'No peak power reading'
          ) : (
            'Aucun relevé de puissance'
          )
        ) : ratio == null ? (
          en ? (
            'Subscribed power unknown'
          ) : (
            'Puissance souscrite inconnue'
          )
        ) : (
          <span>
            <span className={'pill ' + (ratio >= 0.9 ? 'warn' : '')}>{number(ratio * 100, 0)} %</span>{' '}
            {en ? 'of' : 'sur'} {number(peak.subscribedKva)} kVA
          </span>
        )}
        {peak && s.maxPowerDays < c.elapsedDays && (
          <span>{(en ? 'Based on ' : 'D’après ') + partly(s.maxPowerDays)}</span>
        )}
      </Metric>
      <Metric
        title={en ? 'Night baseload' : 'Talon de nuit'}
        icon="moon"
        value={s.baseloadW === null ? null : number(s.baseloadW, 0)}
        unit="W"
      >
        {s.baseloadW === null
          ? en
            ? 'Needs hourly readings from 01:00 to 05:00'
            : 'Nécessite le détail horaire de 01:00 à 05:00'
          : (en ? 'Median' : 'Médiane') + ' · 01:00 – 05:00'}
        {s.baseloadW !== null && !day && s.baseloadNights < c.elapsedDays && (
          <span>
            {en
              ? `Based on ${count(s.baseloadNights, 'night')} of ${c.elapsedDays}`
              : `D’après ${count(s.baseloadNights, 'nuit')} sur ${c.elapsedDays}`}
          </span>
        )}
      </Metric>
    </div>
  )
}

function Bill({ summary: s }: { summary: Summary }) {
  const { en, eur, period, kwh, count } = useLocale()
  const { data, error } = useData('forecast', (signal) => api<Forecast>('forecast', { signal }))
  const { cost, completeness: c } = s
  const previous = s.comparison.previous
  const projected = data?.projection?.totalEur
  const current = data?.toDate.cost.totalEur
  const atLeast = (amount: number | null) =>
    (cost.lowerBound && amount !== null ? '≥ ' : '') + eur(amount)
  const status = cost.lowerBound
    ? en
      ? 'Partial'
      : 'Partiel'
    : cost.totalEur === null
      ? en
        ? 'Unpriced'
        : 'Sans prix'
      : c.complete
        ? c.splitEstimated
          ? en
            ? 'Estimate'
            : 'Estimation'
          : en
            ? 'Complete'
            : 'Complet'
        : en
          ? 'In progress'
          : 'En cours'
  /** What the projection rests on, or what it lacks. */
  function forecastNote({ projection, toDate, recentDays }: Forecast) {
    const known = toDate.totalWh !== null
    if (!projection)
      return (
        (known ? '' : en ? 'No reading this month yet. ' : 'Aucun relevé ce mois-ci pour l’instant. ') +
        (en
          ? `The estimate needs 7 complete days among the last 28 (${recentDays} known).`
          : `L’estimation demande 7 jours complets parmi les 28 derniers (${recentDays} connus).`)
      )
    if (projection.totalEur === null)
      return en
        ? 'No estimate: a tariff, a price or a Tempo colour is missing.'
        : 'Pas d’estimation : un tarif, un prix ou une couleur Tempo manque.'
    return (
      (en
        ? `Based on ${count(projection.basedOnDays)} among the last 28.`
        : `D’après ${count(projection.basedOnDays)} parmi les 28 derniers.`) +
      (projection.splitEstimated
        ? en
          ? ' Some of the tariff breakdown is estimated.'
          : ' La répartition tarifaire est en partie estimée.'
        : '')
    )
  }
  return (
    <section className="card bill">
      <div className="row">
        <h2>{en ? 'Cost details' : 'Détail du coût'}</h2>
        <span className={'pill ' + (!c.complete || c.splitEstimated ? 'warn' : '')}>
          {c.complete && !c.splitEstimated && <Icon name="check" />}
          {status}
        </span>
      </div>
      {/* An estimate and a minimum are two different things: a cost can be either, or both. */}
      {c.splitEstimated && !c.complete && (
        <p>
          <span className="pill warn">{en ? 'Estimated split' : 'Répartition estimée'}</span>
        </p>
      )}
      {cost.lowerBound && (
        <p>
          {en ? 'Minimum · missing or partial days' : 'Minimum · jours absents ou partiels'} (
          {c.missingDays + c.partialDays})
        </p>
      )}
      {cost.unpricedWh > 0 && cost.pricedEnergyEur > 0 && (
        <p>
          {en
            ? `Priced so far: ${eur(cost.pricedEnergyEur)} of energy. ${kwh(cost.unpricedWh)} have no price.`
            : `Partie chiffrée : ${eur(cost.pricedEnergyEur)} d’énergie. ${kwh(cost.unpricedWh)} restent sans prix.`}
        </p>
      )}
      <dl>
        <div>
          <dt>{en ? 'Energy' : 'Énergie'}</dt>
          <dd>{atLeast(cost.energyEur)}</dd>
        </div>
        <div>
          <dt>{en ? 'Subscription' : 'Abonnement'}</dt>
          <dd>{eur(cost.subscriptionEur)}</dd>
        </div>
        <div className="total">
          <dt>{en ? 'Period total' : 'Total de la période'}</dt>
          <dd>{atLeast(cost.totalEur)}</dd>
        </div>
      </dl>
      {s.period === 'month' && s.avgDailyWh !== null && previous.avgDailyWh !== null && (
        <div className="comparison">
          <h3>{en ? 'Daily average' : 'Moyenne quotidienne'}</h3>
          {[s, previous].map((row) => (
            <div key={row.start}>
              <p>
                <span>
                  {period('month', row.start)}
                  {row.cost.lowerBound &&
                    ' · ' +
                      count(
                        row.completeness.measuredDays + row.completeness.estimatedDays,
                        en ? 'complete day' : 'jour complet',
                        en ? 'complete days' : 'jours complets',
                      )}
                </span>
                <b>{kwh(row.avgDailyWh)}</b>
              </p>
              <div className="track">
                <div
                  style={{
                    width:
                      (100 * row.avgDailyWh!) / Math.max(s.avgDailyWh!, previous.avgDailyWh!, 1) + '%',
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
      {!data ? (
        <State error={error} />
      ) : (
        <div className="forecast">
          <h3>
            <Icon name="trend" />
            {period('month', data.today)}
          </h3>
          <dl>
            <div>
              <dt>
                {en ? 'Month to date' : 'À ce jour'}
                {data.toDate.completeness.splitEstimated &&
                  data.toDate.cost.totalEur !== null &&
                  (en ? ' (estimate)' : ' (estimation)')}
              </dt>
              <dd>
                {data.toDate.cost.lowerBound && data.toDate.cost.totalEur !== null ? '≥ ' : ''}
                {eur(data.toDate.cost.totalEur)}
              </dd>
            </div>
            <div>
              <dt>{en ? 'Estimated bill' : 'Fin de mois estimée'}</dt>
              <dd>{eur(data.projection?.totalEur)}</dd>
            </div>
          </dl>
          {projected != null && projected > 0 && current != null && (
            <div className="track">
              <div style={{ width: Math.min(100, (current / projected) * 100) + '%' }} />
            </div>
          )}
          <p>{forecastNote(data)}</p>
        </div>
      )}
    </section>
  )
}

function Insights({ summary: s, found }: { summary: Summary; found?: Availability }) {
  const { en, date, kwh, number, count, fullDate } = useLocale()
  const c = s.completeness
  const to = lastKnowableDay(s)
  const { data, error } = useData(s.start + to, (signal) => alerts(s.start, to, signal))
  const tips: string[] = []
  if ((s.baseloadW ?? 0) >= 200) {
    const few = s.baseloadNights < c.elapsedDays
    const nights = few
      ? en
        ? ` over the ${count(s.baseloadNights, 'known night')}`
        : ` sur ${count(s.baseloadNights, 'nuit connue', 'nuits connues')}`
      : ''
    tips.push(
      en
        ? `High night baseload${nights}. Check which devices stay on between 01:00 and 05:00.`
        : `Talon nocturne élevé${nights}. Vérifiez les appareils qui restent allumés entre 01:00 et 05:00.`,
    )
  }
  if (data?.power.length)
    tips.push(
      en
        ? 'Power close to the limit. Stagger high-power appliances.'
        : 'Puissance proche du seuil. Décalez le démarrage des appareils énergivores.',
    )
  // An even split puts two thirds of any day at peak rates: it says nothing of real habits. The
  // tip needs most of the days to be measured in full, and then says that some are not.
  if (
    (c.splitEstimatedDays + c.partialDays) * 2 < knownDays(s) &&
    s.buckets.hp &&
    s.buckets.hc &&
    s.buckets.hp.wh > 2 * s.buckets.hc.wh &&
    s.buckets.hc.eur * s.buckets.hp.wh < s.buckets.hp.eur * s.buckets.hc.wh
  )
    tips.push(
      en
        ? `Over two thirds of HP/HC usage at peak rates${c.splitEstimated ? ' (partly estimated)' : ''}. Schedule flexible loads off-peak.`
        : `Plus des deux tiers de la consommation HP/HC en heures pleines${c.splitEstimated ? ' (en partie estimé)' : ''}. Programmez les cycles de lavage en heures creuses.`,
    )
  if (c.noTariffDays > 0) {
    const from = found?.tariffFrom
    tips.push(
      from && from > s.start
        ? en
          ? `Add the tariff that applied before ${fullDate(from)} in settings to calculate the cost.`
          : `Ajoutez dans les réglages le tarif en vigueur avant le ${fullDate(from)} pour calculer le coût.`
        : en
          ? 'Add your contract in settings to calculate costs.'
          : 'Renseignez votre contrat dans les réglages pour calculer le coût.',
    )
  }
  const checked = data?.checkedDays
  const unchecked = checked && checked.energy + checked.power === 0
  const partly =
    checked && (checked.energy < c.elapsedDays || checked.power < c.elapsedDays) ? checked : null
  /** Which days could not be judged, so that silence is not taken for good news. */
  function checks({ energy, power }: NonNullable<typeof partly>) {
    const names = [
      energy < c.elapsedDays && (en ? 'consumption' : 'consommation'),
      power < c.elapsedDays && (en ? 'peak power' : 'puissance maximale'),
    ].filter(Boolean)
    const rule = en
      ? ' A day’s consumption is checked against at least 10 complete days among the 28 before.'
      : ' La consommation d’un jour se compare à au moins 10 jours complets parmi les 28 précédents.'
    return (
      (s.period === 'day'
        ? (en ? 'Could not be checked: ' : 'Non vérifiable : ') + names.join(', ')
        : en
          ? `Checked out of ${count(c.elapsedDays)}: consumption ${energy}, peak power ${power}`
          : `Vérifiés sur ${count(c.elapsedDays)} : consommation ${energy}, puissance maximale ${power}`) +
      '.' +
      (energy < c.elapsedDays ? rule : '')
    )
  }
  const raised = (data?.energy.length ?? 0) + (data?.power.length ?? 0)
  return (
    <section className="card insights">
      <h2>
        <Icon name="idea" />
        {en ? 'Insights and tips' : 'Alertes et conseils'}
      </h2>
      {!data ? (
        <State error={error} />
      ) : (
        <>
          {tips.map((t) => (
            <p key={t}>{t}</p>
          ))}
          {!raised && (!tips.length || unchecked) && (
            <p>
              {unchecked
                ? en
                  ? 'Not enough data to look for alerts.'
                  : 'Pas assez de données pour rechercher des alertes.'
                : partly
                  ? en
                    ? 'No alert on the days that could be checked.'
                    : 'Aucune alerte sur les jours vérifiables.'
                  : en
                    ? 'No alerts for the available readings.'
                    : 'Aucune alerte sur les relevés disponibles.'}
            </p>
          )}
          {partly && <p>{checks(partly)}</p>}
          {raised > 0 && (
            <details>
              <summary>
                {en ? 'Unusual readings' : 'Relevés inhabituels'} ({raised})
              </summary>
              {data.energy.map((a) => (
                <p key={a.date}>
                  {date(a.date)} · {kwh(a.wh)} {en ? 'vs typical' : 'au lieu de'} {kwh(a.baselineWh)}
                </p>
              ))}
              {data.power.map((a) => (
                <p key={a.date}>
                  {date(a.date)} · {number(a.va / 1000, 2)} / {number(a.subscribedKva)} kVA
                </p>
              ))}
            </details>
          )}
        </>
      )}
    </section>
  )
}

export function Overview({
  kind,
  query,
  found,
  ready,
  moved,
  show,
}: {
  kind: PeriodKind
  query: string
  found?: Availability
  /** `found` is here, or will not come: the page then does without it. */
  ready: boolean
  moved: boolean
  show: Show
}) {
  const wide = useMedia('(min-width: 740px)')
  const { data, error } = useData(query, (signal) => api<Summary>('summary?' + query, { signal }))
  if (!data || !ready)
    return (
      <div className="card">
        <State error={error} />
      </div>
    )
  if (data.totalWh === null && !data.maxPower && !data.intervals?.length)
    return <Empty kind={kind} found={found} show={show} />
  const year = data.period === 'year'
  const split = <Split key="split" summary={data} />
  const usage = year ? <Weather key="weather" summary={data} /> : <Heatmap key="heat" summary={data} />
  const bill = <Bill key="bill" summary={data} />
  return (
    <div key={query} className="overview">
      <Notice summary={data} found={found} moved={moved} />
      <Metrics summary={data} found={found} />
      <div className="panels">
        <Consumption summary={data} found={found} show={show} />
        {/* One column shows the bill second; the grid keeps it beside the heatmap. */}
        {wide ? [split, usage, bill] : [bill, split, usage]}
        {!year && <Weather key="weather" summary={data} />}
        <Insights summary={data} found={found} />
      </div>
    </div>
  )
}
