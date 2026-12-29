import { useEffect, useRef, useState } from 'react'
import { parisToday } from '../../domain/dates'
import { csv, readings } from './data'
import { Icon, useLocale } from './common'

export function Export({ from, to, close }: { from: string; to: string; close: () => void }) {
  const { en } = useLocale()
  const ref = useRef<HTMLDialogElement>(null)
  const [start, setStart] = useState(from)
  const [end, setEnd] = useState(to)
  const [kind, setKind] = useState<'days' | 'intervals'>('days')
  const [state, setState] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => {
    ref.current?.showModal()
    return () => controller.current?.abort()
  }, [])
  async function download() {
    setState('busy')
    controller.current = new AbortController()
    try {
      const signal = controller.current.signal
      const rows =
        kind === 'days'
          ? await readings('days', start, end, signal)
          : await readings('intervals', start, end, signal)
      if (!rows.length) return setState('empty')
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([csv(rows, kind)], { type: 'text/csv;charset=utf-8' }))
      a.download = `linkwatt-${kind}-${start}-${end}.csv`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 1000)
      ref.current?.close()
    } catch {
      setState('error')
    }
  }
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="export-title">
      <div className="row">
        <h2 id="export-title">{en ? 'Export CSV' : 'Exporter en CSV'}</h2>
        <button aria-label={en ? 'Close' : 'Fermer'} onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </div>
      <p>
        {en
          ? 'Inclusive dates in Paris time. Interval timestamps use UTC.'
          : 'Dates incluses, heure de Paris. Les intervalles sont horodatés en UTC.'}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void download()
        }}
      >
        <fieldset disabled={state === 'busy'}>
          <label>
            {en ? 'Data' : 'Données'}
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value === 'days' ? 'days' : 'intervals')}
            >
              <option value="days">{en ? 'Daily totals' : 'Totaux journaliers'}</option>
              <option value="intervals">{en ? 'Intervals' : 'Intervalles'}</option>
            </select>
          </label>
          <div className="fields">
            <label>
              {en ? 'From' : 'Du'}
              <input
                type="date"
                required
                min="2000-01-01"
                max={parisToday()}
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label>
              {en ? 'Through' : 'Au'}
              <input
                type="date"
                required
                min={start}
                max={parisToday()}
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </label>
          </div>
          <button className="primary">
            <Icon name="download" />
            {state === 'busy' ? '…' : en ? 'Download' : 'Télécharger'}
          </button>
        </fieldset>
        <span role="status">
          {state === 'empty'
            ? en
              ? 'No data in this range.'
              : 'Aucune donnée sur cette période.'
            : state === 'error'
              ? en
                ? 'Download failed.'
                : 'Échec du téléchargement.'
              : null}
        </span>
      </form>
    </dialog>
  )
}
