import { addDays, addMonths, daysBetween, isValidIsoDate } from './dates'

/**
 * - `true`: the user recorded the payment.
 * - `false`: the user says that it was not paid. It never counts as paid.
 * - `null`: nothing was recorded. Once its date has passed, it is assumed to be paid.
 */
export type Paid = boolean | null
export type Instalment = { date: string; amountEur: number; paid: Paid }

/** What a supplier charges during a billing period, before the true-up bill or refund. */
export type BillingPlan = {
  supplier: string | null
  /** First day of consumption of the period. */
  periodStart: string
  /** Day of the true-up, NOT included: its consumption belongs to the next period. */
  trueUpDate: string
  /** The supplier's estimate for the whole period. */
  estimatedKwh: number
  /** Warn when the amount left to pay exceeds this many monthly instalments. */
  warningMultiple: number
  /** Usage before this day no longer stands for the home. Null: detected automatically. */
  usageSince: string | null
  /** Sorted by date, one per date, all within the period. */
  instalments: Instalment[]
}

export const DEFAULT_WARNING_MULTIPLE = 2
export const MAX_INSTALMENTS = 60
/** A billing year, and some margin for a true-up that comes late. */
export const MAX_PERIOD_DAYS = 400
export const MAX_AMOUNT_EUR = 100_000

export type PlanProblem =
  | 'period'
  | 'periodLength'
  | 'noInstalment'
  | 'tooManyInstalments'
  | 'duplicateInstalment'
  | 'instalmentOutside'
  | 'usageSinceFuture'

/** The first thing that does not hold between the fields of a plan. Each field is valid alone. */
export function planProblem(plan: BillingPlan, today: string): PlanProblem | null {
  const { periodStart, trueUpDate, instalments, usageSince } = plan
  if (trueUpDate <= periodStart) return 'period'
  if (daysBetween(periodStart, trueUpDate) > MAX_PERIOD_DAYS) return 'periodLength'
  if (instalments.length === 0) return 'noInstalment'
  if (instalments.length > MAX_INSTALMENTS) return 'tooManyInstalments'
  if (new Set(instalments.map(({ date }) => date)).size < instalments.length)
    return 'duplicateInstalment'
  if (instalments.some(({ date }) => date < periodStart || date >= trueUpDate))
    return 'instalmentOutside'
  if (usageSince !== null && usageSince > today) return 'usageSinceFuture'
  return null
}

/** An amount in euros and whole cents. */
export function isAmount(value: number): boolean {
  return value > 0 && value <= MAX_AMOUNT_EUR && Math.round(value * 100) / 100 === value
}

/**
 * One instalment a month from a first date. Each date is counted from the first one, so that
 * 31 January gives 28 February, then 31 March again.
 */
export function generateInstalments(first: string, count: number, amountEur: number): Instalment[] {
  if (!isValidIsoDate(first) || !Number.isInteger(count) || count < 1) return []
  return Array.from({ length: Math.min(count, MAX_INSTALMENTS) }, (_, i) => ({
    date: addMonths(first, i),
    amountEur,
    paid: null,
  }))
}

/**
 * - `recorded`: marked as paid.
 * - `assumed`: its date has passed and nothing was recorded.
 * - `unpaid`: its date has passed and it is marked as unpaid.
 * - `scheduled`: due today or later, and not recorded as paid yet.
 */
export type PaymentState = 'recorded' | 'assumed' | 'unpaid' | 'scheduled'

export function paymentState({ date, paid }: Instalment, today: string): PaymentState {
  if (paid === true) return 'recorded'
  if (date >= today) return 'scheduled'
  return paid === false ? 'unpaid' : 'assumed'
}

export type Payment = Instalment & { state: PaymentState }
export type Payments = {
  list: Payment[]
  /** Recorded, assumed, and both together. */
  recordedEur: number
  assumedEur: number
  paidEur: number
  /** Marked as unpaid although their date has passed. Counted nowhere else. */
  unpaidEur: number
  scheduledEur: number
  scheduledCount: number
  /** The last instalment that came due, or the first one before that. */
  current: Instalment
  /** The next debit. Null when none is left. */
  next: Instalment | null
}

const cents = (value: number) => Math.round(value * 100) / 100

export function sumPayments(plan: BillingPlan, today: string): Payments {
  const list = plan.instalments.map((row) => ({ ...row, state: paymentState(row, today) }))
  const total = (state: PaymentState) =>
    cents(list.reduce((sum, row) => sum + (row.state === state ? row.amountEur : 0), 0))
  const strip = ({ date, amountEur, paid }: Instalment): Instalment => ({ date, amountEur, paid })
  const scheduled = list.filter(({ state }) => state === 'scheduled')
  const recordedEur = total('recorded')
  const assumedEur = total('assumed')
  return {
    list,
    recordedEur,
    assumedEur,
    paidEur: cents(recordedEur + assumedEur),
    unpaidEur: total('unpaid'),
    scheduledEur: total('scheduled'),
    scheduledCount: scheduled.length,
    current: strip(list.findLast(({ date }) => date <= today) ?? list[0]),
    next: scheduled.length > 0 ? strip(scheduled[0]) : null,
  }
}

/** The year that follows the true-up. */
export function nextPeriod({ trueUpDate }: BillingPlan) {
  return { start: trueUpDate, endExclusive: addMonths(trueUpDate, 12) }
}

/** The last day of consumption of a plan. */
export const lastDay = ({ trueUpDate }: BillingPlan) => addDays(trueUpDate, -1)
