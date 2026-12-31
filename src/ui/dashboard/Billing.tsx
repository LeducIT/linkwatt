import type { BillingPlan } from '../../domain/billing'
import type { BillingForecast, Range } from '../../domain/billing-forecast'
import { addDays, addMonths, daysBetween } from '../../domain/dates'
import type { Bucket } from '../../domain/tariff'
import { ceiling, Plot, type Point } from './Charts'
import { Icon, State, useLocale } from './common'
import { api, useData } from './data'
import { numericDate } from './format'
import { Metric } from './Overview'

type Answer = { plan: BillingPlan; forecast: BillingForecast } | { plan: null; forecast: null }
type Props = { plan: BillingPlan; forecast: BillingForecast }

/** Estimated amounts are shown in whole euros: cents would promise too much. */
function useAmounts() {
  const locale = useLocale()
  const { en, number } = locale
  const about = (value: number) => number(Math.abs(Math.round(value)), 0) + '\u00a0€'
  const between = (low: string, high: string) =>
    low === high ? low : en ? `${low} to ${high}` : `de ${low} à ${high}`
  const range = ({ low, high }: Range) => between(about(low), about(high))
  /** A balance: positive to pay, negative to be refunded. */
  const balanceRange = ({ low, high }: Range) => {
    const lo = Math.round(low)
    const hi = Math.round(high)
    if (lo >= 0) return between(about(lo), about(hi))
    if (hi <= 0) return between(about(hi), about(lo))
    return between(
      `${about(lo)} ${en ? 'refunded' : lo === -1 ? 'remboursé' : 'remboursés'}`,
      `${about(hi)} ${en ? 'to pay' : 'à payer'}`,
    )
  }
  return { ...locale, about, range, balanceRange }
}

const energyKnown = ({ toDate }: BillingForecast) => toDate.totalWh !== null

/** Why the known energy has no total cost. */
function useGap({ toDate: { cost, completeness: c }, phase }: BillingForecast) {
  const { en, count } = useLocale()
  if (phase === 'upcoming')
    return en ? 'The period has not started' : 'La période n’a pas encore commencé'
  if (cost.totalEur !== null) return null
  if (c.noTariffDays > 0)
    return en ? `No tariff for ${count(c.noTariffDays)}` : `Aucun tarif pour ${count(c.noTariffDays)}`
  if (c.noColorDays > 0)
    return en
      ? `Unknown Tempo colour (${count(c.noColorDays)})`
      : `Couleur Tempo inconnue (${count(c.noColorDays)})`
  if (c.noPriceDays > 0)
    return en
      ? `Price missing from the tariff (${count(c.noPriceDays)})`
      : `Prix manquant dans le tarif (${count(c.noPriceDays)})`
  return en ? 'No consumption reading' : 'Aucun relevé de consommation'
}

function Tiles({ forecast: f }: Props) {
  const { en, eur, number, fullDate, range, balanceRange } = useAmounts()
  const { payments, balance, projection, toDate } = f
  const gap = useGap(f)
  const estimate = <span className="pill warn">{en ? 'Estimate' : 'Estimation'}</span>
  const total = projection?.eur
  const cost = toDate.cost
  return (
    <div className="metrics">
      <Metric
        level={3}
        icon="trend"
        title={en ? 'Estimated true-up' : 'Régularisation estimée'}
        value={balance && number(Math.abs(Math.round(balance.value)), 0)}
        unit="€"
      >
        {balance ? (
          <>
            <span className={'pill ' + (balance.value >= 0.5 ? 'warn' : '')}>
              {Math.round(balance.value) === 0
                ? en
                  ? 'Balanced'
                  : 'À l’équilibre'
                : balance.value > 0
                  ? en
                    ? 'To pay'
                    : 'À payer'
                  : en
                    ? 'Refund'
                    : 'Remboursement'}
            </span>
            <span>
              {en ? 'Range: ' : 'Fourchette : '}
              {balanceRange(balance)}
            </span>
          </>
        ) : en ? (
          'Not available yet'
        ) : (
          'Pas encore disponible'
        )}
      </Metric>
      <Metric
        level={3}
        icon="calendar"
        title={en ? 'Next debit' : 'Prochain prélèvement'}
        value={payments.next && number(payments.next.amountEur, 2, 2)}
        unit="€"
      >
        <span>
          {payments.next
            ? fullDate(payments.next.date)
            : en
              ? 'No instalment left in this period'
              : 'Plus aucune échéance sur la période'}
        </span>
        <span>
          {en ? 'Current instalment: ' : 'Mensualité actuelle : '}
          {eur(payments.current.amountEur)}
        </span>
      </Metric>
      <Metric
        level={3}
        icon="euro"
        title={en ? 'Actual cost to date' : 'Coût réel à ce jour'}
        value={
          cost.totalEur === null ? null : (cost.lowerBound ? '≥ ' : '') + number(cost.totalEur, 2, 2)
        }
        unit="€"
      >
        {gap ? (
          <span>{gap}</span>
        ) : (
          toDate.completeness.splitEstimated && (
            <span className="pill warn">{en ? 'Estimated split' : 'Répartition estimée'}</span>
          )
        )}
        <span>
          {en ? 'Paid: ' : 'Payé : '}
          {eur(payments.paidEur)}
          {payments.assumedEur > 0 &&
            (en
              ? `, of which ${eur(payments.assumedEur)} assumed`
              : `, dont ${eur(payments.assumedEur)} supposés`)}
        </span>
      </Metric>
      <Metric
        level={3}
        icon="bolt"
        title={en ? 'Cost of the full period' : 'Coût de la période entière'}
        value={total ? number(Math.round(total.value), 0) : null}
        unit="€"
      >
        {total ? (
          <>
            {estimate}
            <span>
              {en ? 'Range: ' : 'Fourchette : '}
              {range(total)}
            </span>
          </>
        ) : projection ? (
          en ? (
            'A tariff or a price is missing'
          ) : (
            'Un tarif ou un prix manque'
          )
        ) : en ? (
          'Not enough readings'
        ) : (
          'Pas assez de relevés'
        )}
      </Metric>
    </div>
  )
}

/** Payments received or to come at the end of a day, without the unpaid ones. */
const paidBy = (f: BillingForecast, date: string) =>
  f.payments.list.reduce(
    (sum, row) => sum + (row.state !== 'unpaid' && row.date <= date ? row.amountEur : 0),
    0,
  )

function Chart({ plan, forecast: f }: Props) {
  const { en, eur, date, fullDate, about, range } = useAmounts()
  const { series, periodDays, payments } = f
  const start = plan.periodStart
  /** Beginning of a day, so that a day ends where the next one begins. */
  const x = (day: string) => daysBetween(start, day) / periodDays
  const end = (day: string) => x(addDays(day, 1))
  const hasActual = series.some((point) => point.actualEur !== null)
  const ahead = series.filter((p) => p.projectedEur !== null)
  const hasProjection = ahead.length > 1
  const lowerBound = f.toDate.cost.lowerBound
  const now = series.findLast((point) => point.actualEur !== null)
  const total = paidBy(f, f.lastDay)
  const max = ceiling(
    Math.max(total, ...series.map((p) => Math.max(p.actualEur ?? 0, p.projectedEur?.high ?? 0))),
  )
  const path = (points: [number, number][]) =>
    points.map(([px, value], i) => `${i ? 'L' : 'M'}${px * 1000},${100 - (value / max) * 100}`).join(' ')

  const actual = series.flatMap((p): [number, number][] =>
    p.actualEur === null ? [] : [[end(p.date), p.actualEur]],
  )
  const projected = (key: keyof Range) =>
    ahead.map((p): [number, number] => [end(p.date), p.projectedEur![key]])
  // Payments go up in steps, on their exact dates. What is still to come is dashed, as for costs.
  const steps = (rows: typeof payments.list, from: number, until: number, first: number) => {
    let sum = from
    const points: [number, number][] = [[first, sum]]
    for (const row of rows) {
      points.push([x(row.date), sum])
      sum += row.amountEur
      points.push([x(row.date), sum])
    }
    points.push([until, sum])
    return { points, sum }
  }
  const counted = payments.list.filter(({ state }) => state !== 'unpaid')
  const today = Math.min(1, Math.max(0, x(f.today)))
  const past = steps(
    counted.filter((row) => row.date < f.today),
    0,
    today,
    0,
  )
  const future = steps(
    counted.filter((row) => row.date >= f.today),
    past.sum,
    1,
    today,
  )

  const names = {
    actual: en ? 'Actual cost' : 'Coût réel',
    projected: en ? 'Estimated cost' : 'Coût estimé',
    range: en ? 'Range' : 'Fourchette',
    payments: en ? 'Payments' : 'Versements',
  }
  const colon = en ? ': ' : ' : '
  const describe = (p: BillingForecast['series'][number]) =>
    [
      fullDate(p.date),
      p.actualEur !== null && `${names.actual}${colon}${lowerBound ? '≥ ' : ''}${eur(p.actualEur)}`,
      p.projectedEur &&
        (p.actualEur === null || lowerBound) &&
        `${names.projected}${colon}${about(p.projectedEur.value)} (${range(p.projectedEur)})`,
      `${names.payments}${colon}${eur(paidBy(f, p.date))}`,
    ]
      .filter(Boolean)
      .join('\n')
  const points = series.map((p): Point => ({
    x: end(p.date),
    y: (p.actualEur ?? p.projectedEur?.value ?? paidBy(f, p.date)) / max,
    label: describe(p),
  }))
  const ticks: { x: number; text: string }[] = []
  for (let i = 0; i < periodDays / 30; i += 2) {
    const day = addMonths(start.slice(0, 7) + '-01', i + (start.endsWith('-01') ? 0 : 1))
    const at = x(day)
    if (at <= 0.96) ticks.push({ x: at, text: date(day, { month: 'short' }).replace('.', '') })
  }
  const monthly = series.filter(
    (p) => addDays(p.date, 1).endsWith('-01') || p === now || p === series.at(-1),
  )
  const line = { fill: 'none', strokeWidth: 2.5, vectorEffect: 'non-scaling-stroke' } as const
  return (
    <section className="card consumption">
      <h3 className="title">
        {en ? 'Costs and payments, running total' : 'Coûts et versements cumulés'}
      </h3>
      <Plot points={points} max={max} ticks={ticks} unit="€">
        <svg className="curve" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          {hasProjection && (
            <path
              d={path([...projected('high'), ...projected('low').reverse()]) + 'Z'}
              fill="var(--green)"
              opacity=".2"
            />
          )}
          {today > 0 && today < 1 && (
            <path
              d={`M${today * 1000},0V100`}
              {...line}
              strokeWidth="1"
              stroke="var(--muted)"
              strokeDasharray="2 3"
            />
          )}
          <path d={path(past.points)} {...line} stroke="var(--blue-hp)" />
          <path d={path(future.points)} {...line} stroke="var(--blue-hp)" strokeDasharray="5 4" />
          {hasProjection && (
            <path d={path(projected('value'))} {...line} stroke="var(--green)" strokeDasharray="5 4" />
          )}
          {hasActual && (
            <path d={path([[0, 0], ...actual])} {...line} strokeWidth="3" stroke="var(--green)" />
          )}
        </svg>
      </Plot>
      <div className="legend">
        {hasActual && (
          <span>
            <i className="line" style={{ color: 'var(--green)' }} />
            {names.actual}
            {lowerBound && ' (minimum)'}
          </span>
        )}
        {hasProjection && (
          <span>
            <i className="line dashed" style={{ color: 'var(--green)' }} />
            {names.projected}
          </span>
        )}
        {hasProjection && (
          <span>
            <i className="swatch band" />
            {names.range}
          </span>
        )}
        <span>
          <i className="line" style={{ color: 'var(--blue-hp)' }} />
          {names.payments}
          {payments.scheduledCount > 0 && (en ? ' (dashed: to come)' : ' (pointillés : à venir)')}
        </span>
      </div>
      <details>
        <summary>{en ? 'Show as a table' : 'Voir le tableau'}</summary>
        {/* It scrolls on its own, and the keyboard can reach it. */}
        <div className="table" tabIndex={0} role="group" aria-label={en ? 'Running totals' : 'Cumuls'}>
          <table>
            <thead>
              <tr>
                {[
                  en ? 'Up to' : 'Jusqu’au',
                  names.actual,
                  names.projected,
                  names.range,
                  names.payments,
                ].map((name) => (
                  <th key={name} scope="col">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {monthly.map((p) => (
                <tr key={p.date}>
                  <th scope="row">{numericDate(p.date)}</th>
                  <td>{p.actualEur === null ? '–' : (lowerBound ? '≥ ' : '') + eur(p.actualEur)}</td>
                  <td>{p.projectedEur ? about(p.projectedEur.value) : '–'}</td>
                  <td>{p.projectedEur ? range(p.projectedEur) : '–'}</td>
                  <td>{eur(paidBy(f, p.date))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  )
}

function PaymentsCard({ forecast: f }: Props) {
  const { en, eur, count, about, range } = useAmounts()
  const { payments: p, level, next, phase } = f
  const rows: [string, number, boolean?][] = [
    [en ? 'Recorded as paid' : 'Enregistré comme payé', p.recordedEur],
    [en ? 'Past, assumed to be paid' : 'Passé, supposé payé', p.assumedEur],
    [en ? 'Paid to date' : 'Payé à ce jour', p.paidEur, true],
    [
      en ? `Still to come (${p.scheduledCount})` : `Encore à venir (${p.scheduledCount})`,
      p.scheduledEur,
    ],
  ]
  return (
    <section className="card bill">
      <h3 className="title">{en ? 'Instalments' : 'Mensualités'}</h3>
      <dl>
        {rows.map(([name, amount, total]) => (
          <div key={name} className={total ? 'total' : undefined}>
            <dt>{name}</dt>
            <dd>{eur(amount)}</dd>
          </div>
        ))}
        {p.unpaidEur > 0 && (
          <div>
            <dt>{en ? 'Marked as unpaid, not counted' : 'Marqué impayé, non compté'}</dt>
            <dd>{eur(p.unpaidEur)}</dd>
          </div>
        )}
      </dl>
      {p.assumedEur > 0 && (
        <p>
          {en
            ? 'A past instalment counts as paid unless you mark it as unpaid in settings.'
            : 'Une échéance passée est comptée comme payée, sauf si vous la marquez impayée dans les réglages.'}
        </p>
      )}
      <div className="forecast">
        <h4>{en ? 'To avoid a true-up' : 'Pour éviter une régularisation'}</h4>
        {level ? (
          <>
            <b className="figure">{about(level.value)}</b>
            <p>
              {level.value === 0
                ? en
                  ? 'What is already paid should cover the whole period.'
                  : 'Les versements déjà faits devraient couvrir toute la période.'
                : p.scheduledCount === 1
                  ? en
                    ? `on the remaining instalment (range: ${range(level)}).`
                    : `sur l’échéance restante. Fourchette : ${range(level)}.`
                  : en
                    ? `on each of the ${p.scheduledCount} remaining instalments (range: ${range(level)}).`
                    : `sur chacune des échéances restantes (${p.scheduledCount}). Fourchette : ${range(level)}.`}
            </p>
          </>
        ) : (
          <p>
            {p.scheduledCount === 0
              ? phase === 'ended'
                ? en
                  ? 'The period is over: no instalment can be adjusted.'
                  : 'La période est terminée : plus aucune échéance à ajuster.'
                : en
                  ? 'No instalment is left before the true-up, so the balance cannot be spread.'
                  : 'Plus aucune échéance avant la régularisation : le solde ne peut plus être lissé.'
              : en
                ? 'Not available without a projected cost.'
                : 'Indisponible sans coût estimé.'}
          </p>
        )}
        <h4>{en ? 'Likely instalment next year' : 'Mensualité probable l’an prochain'}</h4>
        {next ? (
          <>
            <b className="figure">{about(next.instalmentEur.value)}</b>
            <p>
              {en
                ? `for an estimated ${about(next.eur.value)} a year over ${count(next.instalments, 'instalment')} (range: ${range(next.instalmentEur)}).`
                : `pour une année estimée à ${about(next.eur.value)}, sur ${count(next.instalments, 'échéance')}. Fourchette : ${range(next.instalmentEur)}.`}
            </p>
          </>
        ) : (
          <p>{en ? 'Not available yet.' : 'Pas encore disponible.'}</p>
        )}
      </div>
    </section>
  )
}

/** Consumption against the supplier's estimate, over the same days each time. */
function Energy({ plan, forecast: f }: Props) {
  const { en, number, count } = useLocale()
  const { toDate, projection, supplier } = f
  const kwh = (wh: number) => number(wh / 1000, 0) + '\u00a0kWh'
  const minimum = toDate.cost.lowerBound
  const compare = (value: number, reference: number) => {
    const percent = (100 * (value - reference)) / reference
    const rounded = Math.round(Math.abs(percent))
    if (rounded === 0) return en ? 'as estimated' : 'conforme à l’estimation'
    return percent > 0
      ? en
        ? `${rounded}\u00a0% above the estimate`
        : `${rounded}\u00a0% au-dessus de l’estimation`
      : en
        ? `${rounded}\u00a0% below the estimate`
        : `${rounded}\u00a0% en dessous de l’estimation`
  }
  const bars = (rows: { name: string; wh: number; text: string; own?: boolean }[]) => {
    const max = Math.max(1, ...rows.map(({ wh }) => wh))
    return rows.map(({ name, wh, text, own }) => (
      <div key={name}>
        <p>
          <span>{name}</span>
          <b>{text}</b>
        </p>
        <div className="track">
          <div style={{ width: (100 * wh) / max + '%', ...(!own && { background: 'var(--muted)' }) }} />
        </div>
      </div>
    ))
  }
  return (
    <section className="card energy">
      <h3 className="title">
        {en ? 'Consumption and supplier estimate' : 'Consommation et estimation du fournisseur'}
      </h3>
      {f.elapsedDays > 0 && (
        <div className="comparison">
          <h4>
            {en
              ? `To date · ${count(f.elapsedDays)} of ${f.periodDays}`
              : `À ce jour · ${count(f.elapsedDays)} sur ${f.periodDays}`}
          </h4>
          {energyKnown(f)
            ? bars([
                {
                  name: en ? 'Your consumption' : 'Votre consommation',
                  wh: toDate.totalWh!,
                  text: (minimum ? '≥ ' : '') + kwh(toDate.totalWh!),
                  own: true,
                },
                {
                  name: en ? 'Estimate for the same days' : 'Estimation pour les mêmes jours',
                  wh: supplier.proratedWh,
                  text: kwh(supplier.proratedWh),
                },
              ])
            : null}
          <p className="verdict">
            {!energyKnown(f)
              ? en
                ? 'No consumption reading since the start of the period.'
                : 'Aucun relevé de consommation depuis le début de la période.'
              : !minimum
                ? compare(toDate.totalWh!, supplier.proratedWh)
                : projection
                  ? en
                    ? `Days are missing. With them estimated: ${kwh(projection.toDateWh)}, ${compare(projection.toDateWh, supplier.proratedWh)}.`
                    : `Des jours manquent. En les estimant : ${kwh(projection.toDateWh)}, ${compare(projection.toDateWh, supplier.proratedWh)}.`
                  : en
                    ? 'Days are missing: the two figures cannot be compared.'
                    : 'Des jours manquent : les deux valeurs ne sont pas comparables.'}
          </p>
        </div>
      )}
      <div className="comparison">
        <h4>{en ? 'Full period' : 'Période entière'}</h4>
        {bars([
          ...(projection
            ? [
                {
                  name: en ? 'Your consumption (estimate)' : 'Votre consommation (estimation)',
                  wh: projection.wh.value,
                  text: kwh(projection.wh.value),
                  own: true,
                },
              ]
            : []),
          {
            name: plan.supplier
              ? (en ? 'Estimate from ' : 'Estimation de ') + plan.supplier
              : en
                ? 'Supplier estimate'
                : 'Estimation du fournisseur',
            wh: supplier.estimatedWh,
            text: kwh(supplier.estimatedWh),
          },
        ])}
        <p className="verdict">
          {projection
            ? (en ? 'Range: ' : 'Fourchette : ') +
              (en
                ? `${kwh(projection.wh.low)} to ${kwh(projection.wh.high)}`
                : `de ${kwh(projection.wh.low)} à ${kwh(projection.wh.high)}`) +
              ' · ' +
              compare(projection.wh.value, supplier.estimatedWh)
            : en
              ? 'Your consumption cannot be projected yet.'
              : 'Votre consommation ne peut pas encore être estimée.'}
        </p>
      </div>
      <p>
        {en
          ? 'The supplier estimate is spread evenly over the days, whatever the season.'
          : 'L’estimation du fournisseur est répartie également entre les jours, sans tenir compte des saisons.'}
      </p>
    </section>
  )
}

/** What the figures rest on, in sentences. */
function Basis({ plan, forecast: f }: Props) {
  const { en, band, number, count, fullDate, kwh } = useLocale()
  const { usage, tariff, projection, missing } = f
  const items: string[] = []
  if (usage.basis === 'seasonal') {
    items.push(
      en
        ? `Days to come follow the same months of the last twelve (${count(usage.basisDays)} known), so the seasons are taken into account.`
        : `Les jours à venir suivent les mêmes mois des douze derniers (${count(usage.basisDays)} connus) : les saisons sont prises en compte.`,
    )
    const change = usage.trend === null ? 0 : Math.round(100 * (usage.trend - 1))
    if (change !== 0)
      items.push(
        en
          ? `Last year’s days are adjusted by ${change > 0 ? '+' : '−'}${Math.abs(change)} %, half of the gap seen over the last weeks.`
          : `Les jours de l’an dernier sont corrigés de ${change > 0 ? '+' : '−'}${Math.abs(change)} %, la moitié de l’écart constaté ces dernières semaines.`,
      )
  } else if (usage.basis === 'recent')
    items.push(
      en
        ? `Days to come follow the average of ${count(usage.basisDays)} of recent usage, from ${fullDate(usage.basisStart!)} to ${fullDate(usage.basisEnd!)}.`
        : `Les jours à venir suivent la moyenne de ${count(usage.basisDays)} de consommation récente, du ${fullDate(usage.basisStart!)} au ${fullDate(usage.basisEnd!)}.`,
    )
  const found = usage.detected
  if (usage.source === 'manual')
    items.push(
      (en
        ? `Usage counted since ${fullDate(usage.since!)}: the date you chose.`
        : `Consommation prise en compte depuis le ${fullDate(usage.since!)} : la date que vous avez choisie.`) +
        (found && found.date !== usage.since
          ? en
            ? ` The readings show a change on ${fullDate(found.date)}.`
            : ` Les relevés montrent un changement le ${fullDate(found.date)}.`
          : ''),
    )
  else if (found)
    items.push(
      en
        ? `Usage counted since ${fullDate(found.date)}: a lasting change was detected that day, from about ${kwh(found.beforeWh)} to ${kwh(found.afterWh)} a day. Earlier days are not used for the days to come.`
        : `Consommation prise en compte depuis le ${fullDate(found.date)} : un changement durable a été détecté ce jour-là, d’environ ${kwh(found.beforeWh)} à ${kwh(found.afterWh)} par jour. Les jours antérieurs ne servent pas à estimer la suite.`,
    )
  else
    items.push(
      en ? 'No lasting change of usage detected.' : 'Aucun changement durable de consommation détecté.',
    )
  if (tariff.last && missing !== 'tariff' && f.phase !== 'ended')
    items.push(
      tariff.changes.length > 0
        ? en
          ? `Days to come are priced with the tariffs already dated in settings (${tariff.changes.map(numericDate).join(', ')}), the last one until the end.`
          : `Les jours à venir sont chiffrés avec les tarifs déjà datés dans les réglages (${tariff.changes.map(numericDate).join(', ')}), le dernier restant valable jusqu’à la fin.`
        : en
          ? `Days to come are priced with the latest known tariff, dated ${fullDate(tariff.last)}. A later price change would change the result.`
          : `Les jours à venir sont chiffrés avec le dernier tarif connu, du ${fullDate(tariff.last)}. Un changement de prix modifierait le résultat.`,
    )
  if (projection && projection.filledDays > 0)
    items.push(
      en
        ? `${count(projection.filledDays)} without a complete reading or price: estimated in the projection only.`
        : `${count(projection.filledDays)} sans relevé complet ou sans prix : ${projection.filledDays === 1 ? 'estimé' : 'estimés'} uniquement dans la projection.`,
    )
  const bands = Object.entries(projection?.buckets ?? {}) as [Bucket, { wh: number }][]
  const sum = bands.reduce((total, [, { wh }]) => total + wh, 0)
  if (bands.length > 1 && sum > 0)
    items.push(
      (en ? 'Projected breakdown: ' : 'Répartition projetée : ') +
        bands.map(([key, { wh }]) => `${band[key]} ${number((100 * wh) / sum, 0)} %`).join(', ') +
        (projection!.splitEstimated ? (en ? ' (partly estimated).' : ' (en partie estimée).') : '.'),
    )
  if (projection)
    items.push(
      en
        ? 'Ranges are rules of thumb, not guarantees.'
        : 'Les fourchettes sont indicatives, sans garantie.',
    )
  return (
    <section className="card basis">
      <h3 className="title">
        <Icon name="info" />
        {en ? 'How this is estimated' : 'Base de l’estimation'}
      </h3>
      {items.map((item, i) => (
        <p key={i}>{item}</p>
      ))}
      <a className="link" href="/app/settings#billing">
        {plan.usageSince
          ? en
            ? 'Change the date or return to automatic detection'
            : 'Changer la date ou revenir à la détection automatique'
          : en
            ? 'Edit the plan or choose a date'
            : 'Modifier le plan ou choisir une date'}
      </a>
    </section>
  )
}

/** What the reader must know before the figures: no estimate, limited history, a possible change. */
function Messages({ plan, forecast: f }: Props) {
  const { en, number, count, fullDate, eur, about } = useAmounts()
  const { usage, missing, warning, phase, balance, tariff } = f
  const exactMultiple = Math.round(warning.multiple * 100) / 100 === warning.multiple
  const multiple = number(warning.multiple, 2)
  const threshold =
    warning.multiple === 1
      ? en
        ? 'the monthly instalment'
        : 'la mensualité'
      : !exactMultiple || multiple === '1'
        ? en
          ? 'the warning threshold'
          : 'le seuil d’alerte'
        : en
          ? `${multiple} times the monthly instalment`
          : `${multiple} fois la mensualité`
  // In whole euros the balance can look no higher than the limit shown in cents: leave it out then.
  const excess =
    balance && Math.round(balance.value) > Math.round(warning.limitEur * 100) / 100
      ? ` (${about(balance.value)})`
      : ''
  const link = (
    <a className="link" href="/app/settings">
      {en ? 'Open settings' : 'Ouvrir les réglages'}
    </a>
  )
  return (
    <>
      {warning.exceeded && balance && (
        <section className="card notice" role="note">
          <h3 className="title">
            <Icon name="info" />
            {en ? 'Your instalments could change' : 'Vos mensualités pourraient changer'}
          </h3>
          <p>
            {en
              ? `The estimated amount to pay${excess} exceeds ${threshold} (${eur(warning.limitEur)}). Some suppliers adjust instalments during the year above such a level. This is only a possibility, based on an estimate.`
              : `Le montant à payer estimé${excess} dépasse ${threshold} (${eur(warning.limitEur)}). Certains fournisseurs ajustent les mensualités en cours d’année au-delà d’un tel niveau. Ce n’est qu’une possibilité, fondée sur une estimation.`}
          </p>
        </section>
      )}
      {missing && (
        <section className="card notice" role="note">
          <h3 className="title">
            <Icon name="info" />
            {en ? 'No estimate yet' : 'Pas encore d’estimation'}
          </h3>
          <p>
            {missing === 'history'
              ? usage.source !== null && usage.since! > addDays(f.today, -28)
                ? en
                  ? `It needs 7 complete days of readings since ${fullDate(usage.since!)} (${usage.recentDays} known).`
                  : `Il faut 7 jours de relevés complets depuis le ${fullDate(usage.since!)} (${count(usage.recentDays, 'connu')}).`
                : en
                  ? `It needs 7 complete days of readings among the last 28 (${usage.recentDays} known), or a full year of history.`
                  : `Il faut 7 jours de relevés complets parmi les 28 derniers (${count(usage.recentDays, 'connu')}), ou une année entière d’historique.`
              : missing === 'price'
                ? en
                  ? 'A price or a Tempo colour is missing, so consumption cannot be priced.'
                  : 'Un prix ou une couleur Tempo manque : la consommation ne peut pas être chiffrée.'
                : tariff.from
                  ? en
                    ? `No tariff applies before ${fullDate(tariff.from)}. Add the one in force since ${fullDate(plan.periodStart)}.`
                    : `Aucun tarif ne s’applique avant le ${fullDate(tariff.from)}. Ajoutez celui en vigueur depuis le ${fullDate(plan.periodStart)}.`
                  : en
                    ? 'No tariff on record. Add your contract to price your consumption.'
                    : 'Aucun tarif enregistré. Ajoutez votre contrat pour chiffrer votre consommation.'}
          </p>
          {missing !== 'history' && link}
        </section>
      )}
      {!missing && usage.basis === 'recent' && phase !== 'ended' && (
        <section className="card notice" role="note">
          <h3 className="title">
            <Icon name="info" />
            {en ? 'Limited history: rough estimate' : 'Historique limité : estimation prudente'}
          </h3>
          <p>
            {en
              ? `It rests only on ${count(usage.basisDays)} of recent usage. Seasonal changes, such as heating, may make it inaccurate: the range is wider until a full year is known.`
              : `Elle repose seulement sur ${count(usage.basisDays)} de consommation récente. Les saisons, comme le chauffage en hiver, peuvent la fausser : la fourchette est plus large tant qu’une année entière n’est pas connue.`}
          </p>
        </section>
      )}
    </>
  )
}

function Details({ plan, forecast }: Props) {
  const { en, fullDate } = useLocale()
  const { phase } = forecast
  return (
    <>
      <p>
        {plan.supplier && plan.supplier + ' · '}
        {en
          ? `From ${fullDate(plan.periodStart)} to ${fullDate(forecast.lastDay)}, true-up on ${fullDate(plan.trueUpDate)}.`
          : `Du ${fullDate(plan.periodStart)} au ${fullDate(forecast.lastDay)}, régularisation le ${fullDate(plan.trueUpDate)}.`}{' '}
        {phase === 'upcoming'
          ? en
            ? 'This period has not started: everything below is an estimate.'
            : 'Cette période n’a pas commencé : tout ce qui suit est une estimation.'
          : phase === 'ended'
            ? en
              ? 'This period is over: compare this estimate with your bill, then enter the new plan in settings.'
              : 'Cette période est terminée : comparez cette estimation à votre facture, puis saisissez le nouveau plan dans les réglages.'
            : ''}
      </p>
      <Messages plan={plan} forecast={forecast} />
      <Tiles plan={plan} forecast={forecast} />
      <div className="panels">
        <Chart plan={plan} forecast={forecast} />
        <PaymentsCard plan={plan} forecast={forecast} />
        <Energy plan={plan} forecast={forecast} />
        <Basis plan={plan} forecast={forecast} />
      </div>
    </>
  )
}

/** The billing period of the supplier. It does not follow the period chosen above. */
export function Billing() {
  const { en } = useLocale()
  const { data, error } = useData('billing', (signal) => api<Answer>('billing', { signal }))
  const content = data?.plan && <Details plan={data.plan} forecast={data.forecast} />
  return (
    <section className="billing" aria-labelledby="billing-title">
      <div className="row">
        <h2 id="billing-title">{en ? 'Instalments and true-up' : 'Mensualités et régularisation'}</h2>
        {content && <span className="pill warn">{en ? 'Estimates' : 'Estimations'}</span>}
      </div>
      {content ??
        (data ? (
          <div className="card invite">
            <span className="badge-icon">
              <Icon name="calendar" />
            </span>
            <h3>{en ? 'Will your instalments be enough?' : 'Vos mensualités suffiront-elles ?'}</h3>
            <p>
              {en
                ? 'Enter your supplier’s payment schedule to compare it with your actual costs and estimate the bill or refund at the end of the period.'
                : 'Renseignez l’échéancier de votre fournisseur pour le comparer à vos coûts réels et estimer la facture ou le remboursement de fin de période.'}
            </p>
            <a className="primary" href="/app/settings#billing">
              {en ? 'Set up the billing plan' : 'Configurer le plan de facturation'}
            </a>
          </div>
        ) : (
          <div className="card">
            <State error={error} />
          </div>
        ))}
    </section>
  )
}
