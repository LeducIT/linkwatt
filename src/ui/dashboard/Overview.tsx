import type { ReactNode } from 'react'
import type { Forecast } from '../../domain/forecast'
import { Consumption, Heatmap, Split, Weather } from './Charts'
import { alerts, api, through, useData, type Summary } from './data'
import { Icon, State, useLocale, useMedia } from './common'

function Metric({
  icon,
  title,
  value,
  unit,
  children,
}: {
  icon: 'bolt' | 'euro' | 'peak' | 'moon'
  title: string
  value: string | null
  unit: string
  children: ReactNode
}) {
  const { number } = useLocale()
  return (
    <section className={'card metric ' + icon}>
      <h2>
        <span className="badge-icon">
          <Icon name={icon} />
        </span>
        {title}
      </h2>
      <strong>
        {value ?? number(null)} <small>{value === null ? '' : unit}</small>
      </strong>
      <div className="detail">{children}</div>
    </section>
  )
}

function Metrics({ summary: s }: { summary: Summary }) {
  const { en, number, eur, kwh } = useLocale()
  const { previous, deltaWh, deltaEur } = s.comparison
  const peak = s.maxPower
  const ratio = peak?.ratio
  const prefix = s.cost.lowerBound ? '≥ ' : ''
  const prior = {
    day: en ? 'previous day' : 'la veille',
    week: en ? 'previous week' : 'semaine préc.',
    month: en ? 'previous month' : 'mois préc.',
    year: en ? 'previous year' : 'année préc.',
  }[s.period]
  const change = (delta: number | null, before: number | null, amount: string) => {
    if (delta === null || before === null)
      return en ? 'Comparison unavailable' : 'Comparaison indisponible'
    const percent = before > 0 ? Math.abs((100 * delta) / before) : null
    // The arrow is visual only; screen readers get the direction in words.
    const direction =
      delta > 0 ? (en ? 'Up' : 'En hausse de') : delta < 0 ? (en ? 'Down' : 'En baisse de') : 'Stable'
    return (
      <>
        <span className={'pill ' + (delta > 0 ? 'warn' : '')}>
          <span aria-hidden="true">{delta > 0 ? '↗' : delta < 0 ? '↘' : '='}</span>{' '}
          <span className="sr-only">{direction} </span>
          {percent === null ? amount : number(percent) + ' %'}
        </span>{' '}
        vs {prior}
      </>
    )
  }
  return (
    <div className="metrics">
      <Metric
        title={en ? 'Consumption' : 'Consommation'}
        icon="bolt"
        value={s.totalWh === null ? null : prefix + number(s.totalWh / 1000, 2)}
        unit="kWh"
      >
        {change(deltaWh, previous.totalWh, kwh(deltaWh))}
      </Metric>
      <Metric
        title={en ? 'Total cost' : 'Coût total'}
        icon="euro"
        value={s.cost.totalEur === null ? null : prefix + number(s.cost.totalEur, 2, 2)}
        unit="€"
      >
        {change(deltaEur, previous.cost.totalEur, eur(deltaEur))}
      </Metric>
      <Metric
        title={en ? 'Peak power' : 'Puissance max.'}
        icon="peak"
        value={peak ? number(peak.va / 1000, 2) : null}
        unit="kVA"
      >
        {ratio == null ? (
          en ? (
            'Limit unavailable'
          ) : (
            'Seuil indisponible'
          )
        ) : (
          <>
            <span className={'pill ' + (ratio >= 0.9 ? 'warn' : '')}>{number(ratio * 100, 0)} %</span>{' '}
            {en ? 'of' : 'sur'} {number(peak?.subscribedKva)} kVA
          </>
        )}
      </Metric>
      <Metric
        title={en ? 'Night baseload' : 'Talon de nuit'}
        icon="moon"
        value={s.baseloadW === null ? null : number(s.baseloadW, 0)}
        unit="W"
      >
        {en ? 'Median · 1 am – 5 am' : 'Médiane · 1 h – 5 h'}
      </Metric>
    </div>
  )
}

function Bill({ summary: s }: { summary: Summary }) {
  const { en, eur, period, kwh } = useLocale()
  const { data, error } = useData('forecast', (signal) => api<Forecast>('forecast', { signal }))
  const { cost, completeness: c } = s
  const previous = s.comparison.previous
  const projected = data?.projection?.totalEur
  const current = data?.toDate.cost.totalEur
  const status = cost.lowerBound
    ? en
      ? 'Partial'
      : 'Partiel'
    : cost.totalEur === null
      ? en
        ? 'Unpriced'
        : 'Sans prix'
      : c.complete
        ? en
          ? 'Complete'
          : 'Complet'
        : en
          ? 'In progress'
          : 'En cours'
  return (
    <section className="card bill">
      <div className="row">
        <h2>{en ? 'Cost details' : 'Détail du coût'}</h2>
        <span className={'pill ' + (!c.complete ? 'warn' : '')}>
          {c.complete && <Icon name="check" />}
          {status}
        </span>
      </div>
      {c.splitEstimated && (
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
      {cost.totalEur === null && (
        <p>
          {en
            ? 'Check tariff dates, prices and Tempo colours.'
            : 'Vérifiez les dates, les prix et les couleurs Tempo.'}
        </p>
      )}
      <dl>
        <div>
          <dt>{en ? 'Energy' : 'Énergie'}</dt>
          <dd>{eur(cost.energyEur)}</dd>
        </div>
        <div>
          <dt>{en ? 'Subscription' : 'Abonnement'}</dt>
          <dd>{eur(cost.subscriptionEur)}</dd>
        </div>
        <div className="total">
          <dt>{en ? 'Period total' : 'Total de la période'}</dt>
          <dd>{eur(cost.totalEur)}</dd>
        </div>
      </dl>
      {s.period === 'month' && s.avgDailyWh !== null && previous.avgDailyWh !== null && (
        <div className="comparison">
          <h3>{en ? 'Daily average' : 'Moyenne quotidienne'}</h3>
          {[s, previous].map((row) => (
            <div key={row.start}>
              <p>
                {period('month', row.start)}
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
              <dt>{en ? 'Month to date' : 'À ce jour'}</dt>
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
          {!data.projection && (
            <p>{en ? 'Seven recent days required.' : 'Sept jours récents nécessaires.'}</p>
          )}
        </div>
      )}
    </section>
  )
}

function Insights({ summary: s }: { summary: Summary }) {
  const { en, date, kwh, number } = useLocale()
  const to = through(s.endExclusive)
  const { data, error } = useData(s.start + to, (signal) => alerts(s.start, to, signal))
  const tips: string[] = []
  if ((s.baseloadW ?? 0) >= 200)
    tips.push(
      en
        ? 'High night baseload. Check which devices stay on between 1 am and 5 am.'
        : 'Talon nocturne élevé. Vérifiez les appareils qui restent allumés entre 1 h et 5 h.',
    )
  if (data?.power.length)
    tips.push(
      en
        ? 'Power close to the limit. Stagger high-power appliances.'
        : 'Puissance proche du seuil. Décalez le démarrage des appareils énergivores.',
    )
  if (
    s.buckets.hp &&
    s.buckets.hc &&
    s.buckets.hp.wh > 2 * s.buckets.hc.wh &&
    s.buckets.hc.eur * s.buckets.hp.wh < s.buckets.hp.eur * s.buckets.hc.wh
  )
    tips.push(
      en
        ? 'Over two thirds of HP/HC usage at peak rates. Schedule flexible loads off-peak.'
        : 'Plus des deux tiers de la consommation HP/HC en heures pleines. Programmez les cycles de lavage en heures creuses.',
    )
  if (s.cost.subscriptionEur === null)
    tips.push(
      en
        ? 'Add your contract in settings to calculate costs.'
        : 'Renseignez votre contrat dans les réglages pour calculer le coût.',
    )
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
          {!tips.length && !data.energy.length && (
            <p>
              {en
                ? 'No alerts for the available readings.'
                : 'Aucune alerte sur les relevés disponibles.'}
            </p>
          )}
          {data.energy.length + data.power.length > 0 && (
            <details>
              <summary>
                {en ? 'Unusual readings' : 'Relevés inhabituels'} (
                {data.energy.length + data.power.length})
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

export function Overview({ query }: { query: string }) {
  const { en } = useLocale()
  const wide = useMedia('(min-width: 740px)')
  const { data, error } = useData(query, (signal) => api<Summary>('summary?' + query, { signal }))
  if (!data)
    return (
      <div className="card">
        <State error={error} />
      </div>
    )
  if (data.totalWh === null && !data.maxPower && !data.intervals?.length)
    return (
      <section className="card empty">
        <span className="badge-icon">
          <Icon name="bolt" />
        </span>
        <h2>{en ? 'No readings for this period' : 'Aucun relevé sur cette période'}</h2>
        <p>
          {en
            ? 'Choose another date or check your sync status.'
            : 'Choisissez une autre date ou vérifiez l’état de la synchronisation.'}
        </p>
        <a className="primary" href="/app/settings">
          {en ? 'Open settings' : 'Ouvrir les réglages'}
        </a>
      </section>
    )
  const year = data.period === 'year'
  const split = <Split key="split" summary={data} />
  const usage = year ? <Weather key="weather" summary={data} /> : <Heatmap key="heat" summary={data} />
  const bill = <Bill key="bill" summary={data} />
  return (
    <div key={query} className="overview">
      <Metrics summary={data} />
      <div className="panels">
        <Consumption summary={data} />
        {/* One column shows the bill second; the grid keeps it beside the heatmap. */}
        {wide ? [split, usage, bill] : [bill, split, usage]}
        {!year && <Weather key="weather" summary={data} />}
        <Insights summary={data} />
      </div>
    </div>
  )
}
