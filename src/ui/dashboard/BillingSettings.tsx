import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import {
  DEFAULT_WARNING_MULTIPLE,
  generateInstalments,
  isAmount,
  MAX_AMOUNT_EUR,
  MAX_INSTALMENTS,
  planProblem,
  type BillingPlan,
  type Instalment,
  type PlanProblem,
} from '../../domain/billing'
import { addDays, addMonths, isValidIsoDate, parisToday } from '../../domain/dates'
import { DateInput, Icon, State, useLocale } from './common'
import { api, useData } from './data'

const path = 'settings/billing'
type Row = { id: number; date: string; amount: string; paid: Instalment['paid'] }

let lastId = 0
const toRow = ({ date, amountEur, paid }: Instalment): Row => ({
  id: ++lastId,
  date,
  amount: String(amountEur),
  paid,
})
const paidValue = (paid: Instalment['paid']) => (paid === null ? 'auto' : paid ? 'paid' : 'unpaid')
const parsePaid = (value: string) => (value === 'auto' ? null : value === 'paid')

function useProblems(): Record<PlanProblem, string> {
  const { en } = useLocale()
  return {
    period: en
      ? 'The true-up must come after the start of the period.'
      : 'La régularisation doit suivre le début de la période.',
    periodLength: en
      ? 'The period cannot exceed 400 days.'
      : 'La période ne peut pas dépasser 400 jours.',
    noInstalment: en ? 'Add at least one instalment.' : 'Ajoutez au moins une échéance.',
    tooManyInstalments: en
      ? `At most ${MAX_INSTALMENTS} instalments.`
      : `${MAX_INSTALMENTS} échéances au maximum.`,
    duplicateInstalment: en ? 'Two instalments have the same date.' : 'Deux échéances ont la même date.',
    instalmentOutside: en
      ? 'Every instalment must fall within the period, before the true-up date.'
      : 'Chaque échéance doit tomber dans la période, avant la date de régularisation.',
    usageSinceFuture: en
      ? 'The usage start date cannot be in the future.'
      : 'La date de début de consommation ne peut pas être future.',
  }
}

/** Fills the list: N monthly instalments from a first date, which can then be edited one by one. */
function Generator({
  form,
  start,
  onGenerate,
}: {
  form: string
  start: string
  onGenerate: (instalments: Instalment[]) => void
}) {
  const { en } = useLocale()
  const [date, setDate] = useState(start)
  const [amount, setAmount] = useState('')
  const [count, setCount] = useState('11')
  const ready =
    isValidIsoDate(date) &&
    isAmount(Number(amount)) &&
    Number.isInteger(Number(count)) &&
    Number(count) >= 1 &&
    Number(count) <= MAX_INSTALMENTS
  return (
    <fieldset className="generator">
      <legend className="sr-only">
        {en ? 'Generate monthly instalments' : 'Générer des échéances mensuelles'}
      </legend>
      <h3>{en ? 'Generate monthly instalments' : 'Générer des échéances mensuelles'}</h3>
      <p>
        {en
          ? 'This replaces the list below. You can then edit each instalment. A 31st becomes the last day of shorter months.'
          : 'La liste ci-dessous est remplacée. Vous pourrez ensuite modifier chaque échéance. Un 31 devient le dernier jour des mois plus courts.'}
      </p>
      <div className="fields">
        <DateInput
          label={en ? 'First instalment' : 'Première échéance'}
          form={form}
          defaultValue={start}
          optional
          onChange={setDate}
        />
        <label>
          {en ? 'Instalment amount (€)' : 'Montant de l’échéance (€)'}
          <input
            type="number"
            form={form}
            step="0.01"
            min="0.01"
            max={MAX_AMOUNT_EUR}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <label>
          {en ? 'Number of instalments' : 'Nombre d’échéances'}
          <input
            type="number"
            form={form}
            step="1"
            min="1"
            max={MAX_INSTALMENTS}
            value={count}
            onChange={(e) => setCount(e.target.value)}
          />
        </label>
      </div>
      <button
        type="button"
        className="link"
        disabled={!ready}
        onClick={() => onGenerate(generateInstalments(date, Number(count), Number(amount)))}
      >
        <Icon name="calendar" />
        {en ? 'Generate the instalments' : 'Générer les échéances'}
      </button>
    </fieldset>
  )
}

function Editor({ initial }: { initial: BillingPlan | null }) {
  const { en, eur, count } = useLocale()
  const problems = useProblems()
  const today = parisToday()
  const [saved, setSaved] = useState(initial !== null)
  // Remounts the uncontrolled date fields once the plan is deleted.
  const [version, setVersion] = useState(0)
  const [start, setStart] = useState(initial?.periodStart ?? '')
  const [trueUp, setTrueUp] = useState(initial?.trueUpDate ?? '')
  const [rows, setRows] = useState<Row[]>(() => (initial?.instalments ?? []).map(toRow))
  const [since, setSince] = useState(initial?.usageSince ?? '')
  const [manual, setManual] = useState(!!initial?.usageSince)
  const [status, setStatus] = useState('')
  const [confirming, setConfirming] = useState(false)
  const plan = saved ? initial : null
  const pending = status === 'pending'
  const generatorForm = useId()
  const section = useRef<HTMLElement>(null)
  // The dashboard links here, but the browser looked for the target before it was loaded.
  useEffect(() => {
    if (location.hash === '#billing') section.current?.scrollIntoView?.()
  }, [])

  function edit(id: number, change: Partial<Row>) {
    setRows((list) => list.map((row) => (row.id === id ? { ...row, ...change } : row)))
    setStatus('')
  }
  function generate(instalments: Instalment[]) {
    // What was recorded for a date still holds.
    const paid = new Map(rows.map((row) => [row.date, row.paid]))
    setRows(instalments.map((row) => toRow({ ...row, paid: paid.get(row.date) ?? null })))
    setStatus('')
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const next: BillingPlan = {
      supplier: String(form.get('supplier')).trim() || null,
      periodStart: start,
      trueUpDate: trueUp,
      estimatedKwh: Number(form.get('estimatedKwh')),
      warningMultiple: Number(form.get('warningMultiple')),
      usageSince: manual ? since : null,
      instalments: rows
        .map(({ date, amount, paid }) => ({ date, amountEur: Number(amount), paid }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    }
    const problem = planProblem(next, today)
    if (problem) return setStatus(problem)
    setStatus('pending')
    try {
      await api(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      })
      setRows(next.instalments.map(toRow))
      setSaved(true)
      setStatus('saved')
    } catch (error) {
      setStatus(error instanceof Error && error.message === '400' ? 'invalid' : 'failed')
    }
  }
  async function remove() {
    setStatus('pending')
    try {
      await api(path, { method: 'DELETE' })
      setSaved(false)
      setStart('')
      setTrueUp('')
      setRows([])
      setSince('')
      setManual(false)
      setVersion(version + 1)
      setStatus('deleted')
    } catch {
      setStatus('failed')
    }
    setConfirming(false)
  }
  const messages: Record<string, string> = {
    ...problems,
    pending: '…',
    saved: en ? 'Billing plan saved.' : 'Plan de facturation enregistré.',
    deleted: en ? 'Billing plan deleted.' : 'Plan de facturation supprimé.',
    invalid: en
      ? 'Check the dates and amounts, then retry.'
      : 'Vérifiez les dates et les montants, puis réessayez.',
    failed: en ? 'The change failed. Try again.' : 'La modification a échoué. Réessayez.',
  }
  const total = rows.reduce((sum, { amount }) => sum + Number(amount), 0)
  const last = trueUp ? addDays(trueUp, -1) : undefined
  return (
    <section className="card plan" id="billing" ref={section}>
      <h2>{en ? 'Billing plan' : 'Plan de facturation'}</h2>
      <p>
        {en
          ? 'Your supplier’s payment schedule, to estimate the bill or refund at the end of the period. It stays in your database.'
          : 'L’échéancier de votre fournisseur, pour estimer la facture ou le remboursement de fin de période. Il reste dans votre base de données.'}
      </p>
      <form onSubmit={submit} key={version}>
        <fieldset disabled={pending} onInput={() => setStatus('')}>
          <div className="fields">
            <label>
              {en ? 'Supplier (optional)' : 'Fournisseur (facultatif)'}
              <input
                name="supplier"
                maxLength={80}
                autoComplete="off"
                defaultValue={plan?.supplier ?? ''}
              />
            </label>
            <label>
              {en
                ? 'Supplier estimate (kWh for the period)'
                : 'Estimation du fournisseur (kWh sur la période)'}
              <input
                name="estimatedKwh"
                type="number"
                step="any"
                min="1"
                max="1000000"
                required
                defaultValue={plan?.estimatedKwh}
              />
            </label>
            <DateInput
              label={en ? 'Start of the period' : 'Début de la période'}
              defaultValue={start}
              onChange={setStart}
            />
            <DateInput
              label={en ? 'True-up date' : 'Date de régularisation'}
              defaultValue={trueUp}
              onChange={setTrueUp}
            />
          </div>
          <p>
            {en
              ? 'The true-up date is not part of the period: that day’s consumption belongs to the next one. A year from 1 March ends with a true-up on 1 March.'
              : 'La date de régularisation ne fait pas partie de la période : la consommation de ce jour compte pour la suivante. Une année commencée un 1er mars se termine par une régularisation le 1er mars.'}
          </p>

          <Generator
            key={start && isValidIsoDate(start) ? start : 'none'}
            form={generatorForm}
            start={rows[0]?.date || start}
            onGenerate={generate}
          />

          <div>
            <h3>{en ? 'Instalments' : 'Échéances'}</h3>
            <p>
              {rows.length > 0
                ? `${count(rows.length, en ? 'instalment' : 'échéance')} · ${eur(total)}. `
                : en
                  ? 'None yet. '
                  : 'Aucune pour l’instant. '}
              {en
                ? 'On “Automatic”, an instalment counts as paid once its date has passed.'
                : 'En « Automatique », une échéance est comptée comme payée une fois sa date passée.'}
            </p>
          </div>
          {rows.length > 0 && (
            <ol className="instalments">
              {rows.map((row, i) => (
                <li className="instalment" key={row.id}>
                  <DateInput
                    label={`Date ${i + 1}`}
                    defaultValue={row.date}
                    min={start || undefined}
                    max={last}
                    onChange={(date) => edit(row.id, { date })}
                  />
                  <label>
                    {en ? 'Amount (€)' : 'Montant (€)'}
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={row.amount}
                      onChange={(e) => edit(row.id, { amount: e.target.value })}
                    />
                  </label>
                  <label>
                    {en ? 'Payment' : 'Paiement'}
                    <select
                      value={paidValue(row.paid)}
                      onChange={(e) => edit(row.id, { paid: parsePaid(e.target.value) })}
                    >
                      <option value="auto">{en ? 'Automatic' : 'Automatique'}</option>
                      <option value="paid">{en ? 'Paid' : 'Payée'}</option>
                      <option value="unpaid">{en ? 'Unpaid' : 'Impayée'}</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    aria-label={en ? `Remove instalment ${i + 1}` : `Supprimer l’échéance ${i + 1}`}
                    onClick={() => {
                      setRows(rows.filter(({ id }) => id !== row.id))
                      setStatus('')
                    }}
                  >
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ol>
          )}
          {rows.length < MAX_INSTALMENTS && (
            <button
              type="button"
              className="link"
              onClick={() => {
                const previous = rows.at(-1)
                const date = previous?.date ? addMonths(previous.date, 1) : start
                setRows([...rows, { id: ++lastId, date, amount: previous?.amount ?? '', paid: null }])
                setStatus('')
              }}
            >
              <Icon name="plus" />
              {en ? 'Add an instalment' : 'Ajouter une échéance'}
            </button>
          )}

          <div>
            <h3>{en ? 'Forecast' : 'Estimation'}</h3>
          </div>
          <div className="fields">
            <label className="wide">
              {en ? 'Usage to rely on' : 'Consommation à prendre en compte'}
              <select
                value={manual ? 'manual' : 'auto'}
                onChange={(e) => {
                  setManual(e.target.value === 'manual')
                  setStatus('')
                }}
              >
                <option value="auto">{en ? 'Automatic detection' : 'Détection automatique'}</option>
                <option value="manual">
                  {en ? 'Since a date I choose' : 'Depuis une date choisie'}
                </option>
              </select>
            </label>
            {manual && (
              <DateInput
                label={en ? 'Usage since' : 'Consommation depuis le'}
                defaultValue={since}
                max={today}
                onChange={setSince}
              />
            )}
            <label>
              {en ? 'Warning threshold (× instalment)' : 'Seuil d’alerte (× mensualité)'}
              <input
                name="warningMultiple"
                type="number"
                step="any"
                min="0.1"
                max="100"
                required
                defaultValue={plan?.warningMultiple ?? DEFAULT_WARNING_MULTIPLE}
              />
            </label>
          </div>
          <p>
            {en
              ? 'Choose a date if your usage changed for good, for example when you moved in: earlier days no longer weigh on the estimate. Automatic detection looks for such a change by itself.'
              : 'Choisissez une date si votre consommation a changé durablement, par exemple à votre emménagement : les jours antérieurs ne pèsent plus sur l’estimation. La détection automatique cherche elle-même un tel changement.'}
          </p>
          <button className="primary">
            {en ? 'Save the billing plan' : 'Enregistrer le plan de facturation'}
          </button>
        </fieldset>
        <span role="status">{messages[status]}</span>
        {saved &&
          (confirming ? (
            <div className="row">
              <p>
                {en
                  ? 'Delete the plan and all its instalments?'
                  : 'Supprimer le plan et toutes ses échéances ?'}
              </p>
              <button type="button" className="danger" disabled={pending} onClick={remove}>
                {en ? 'Delete for good' : 'Supprimer définitivement'}
              </button>
              <button type="button" disabled={pending} onClick={() => setConfirming(false)}>
                {en ? 'Cancel' : 'Annuler'}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="danger"
              disabled={pending}
              onClick={() => setConfirming(true)}
            >
              {en ? 'Delete the plan' : 'Supprimer le plan'}
            </button>
          ))}
      </form>
      {/* Keeps the generator's scratch inputs out of the main form's constraint validation. */}
      <form id={generatorForm} noValidate hidden onSubmit={(e) => e.preventDefault()} />
    </section>
  )
}

export function BillingSettings() {
  const { data, error } = useData(path, (signal) => api<{ plan: BillingPlan | null }>(path, { signal }))
  if (!data)
    return (
      <section className="card plan">
        <State error={error} />
      </section>
    )
  return <Editor initial={data.plan ?? null} />
}
