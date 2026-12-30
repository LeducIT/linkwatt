import type { ReactNode } from 'react'
import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { Bucket } from '../../domain/tariff'
import { format, numericDate, parseDate } from './format'

export const Language = createContext(false)
export function useLocale() {
  const en = useContext(Language)
  const band: Record<Bucket, string> = {
    base: 'Base',
    hp: en ? 'Peak' : 'Heures pleines',
    hc: en ? 'Off-peak' : 'Heures creuses',
    blue_hp: en ? 'Blue · Peak' : 'Bleu · HP',
    blue_hc: en ? 'Blue · Off-peak' : 'Bleu · HC',
    white_hp: en ? 'White · Peak' : 'Blanc · HP',
    white_hc: en ? 'White · Off-peak' : 'Blanc · HC',
    red_hp: en ? 'Red · Peak' : 'Rouge · HP',
    red_hc: en ? 'Red · Off-peak' : 'Rouge · HC',
  }
  return { en, band, ...format(en) }
}

export function useMedia(query: string) {
  return useSyncExternalStore(
    (change) => {
      const media = matchMedia(query)
      media.addEventListener('change', change)
      return () => media.removeEventListener('change', change)
    },
    () => matchMedia(query).matches,
  )
}

const paths = {
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  settings:
    'M4 7h8m4 0h4M4 17h4m4 0h8M16 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M12 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  moon: 'M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2q-9 10 0 20 9-10 0-20',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  calendar: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2M7 3v4m10-4v4M3 10h18',
  prev: 'm14 6-6 6 6 6',
  next: 'm10 6 6 6-6 6',
  bolt: 'M14 2 4 14h7l-1 8 10-12h-7z',
  euro: 'M19 5a8.6 9 0 1 0 0 14M3 10h12M3 14h10',
  peak: 'M2 12h5l3-9 4 18 3-9h5',
  close: 'm6 6 12 12M6 18 18 6',
  check: 'm5 12 4 4L19 6',
  idea: 'M9 21h6m-6-4c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9z',
  trend: 'm3 17 7-7 4 4 7-8m-6 0h6v6',
  plus: 'M4 12h16M12 4v16',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 11v6M12 7.2v.1',
}
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  )
}

export function State({ error, children }: { error?: boolean; children?: ReactNode }) {
  const { en } = useLocale()
  return (
    <div className="state" role={error ? 'alert' : 'status'}>
      {error ? (
        <>
          {en ? 'Unable to load data.' : 'Chargement impossible.'}{' '}
          <button className="link" onClick={() => location.reload()}>
            {en ? 'Retry' : 'Réessayer'}
          </button>
        </>
      ) : (
        (children ?? (en ? 'Loading…' : 'Chargement…'))
      )}
    </div>
  )
}

/**
 * A real button that opens the native calendar popup while keeping `<input type="date">`
 * out of the tab order and accessibility tree, so keyboard focus never enters invisible
 * locale-ordered date segments.
 */
export function CalendarButton({
  value,
  min,
  max,
  form,
  onPick,
  label,
  disabled,
  children,
}: {
  value: string
  min?: string
  max?: string
  form?: string
  onPick: (day: string) => void
  label?: string
  disabled?: boolean
  children: ReactNode
}) {
  const picker = useRef<HTMLInputElement>(null)
  function open() {
    const input = picker.current
    if (!input) return
    try {
      if (typeof input.showPicker === 'function') {
        input.showPicker()
        return
      }
    } catch {
      // Fall back if the browser refuses showPicker().
    }
    input.click()
  }
  return (
    <span className="calendar">
      <button type="button" aria-label={label} disabled={disabled} onClick={open}>
        {children}
      </button>
      <input
        ref={picker}
        type="date"
        form={form}
        tabIndex={-1}
        aria-hidden="true"
        min={min}
        max={max}
        value={value}
        onChange={(e) => {
          if (e.target.value && e.target.validity.valid) onPick(e.target.value)
        }}
      />
    </span>
  )
}

/**
 * A day typed as `JJ/MM/AAAA`. A native date input writes it in the order of the browser locale,
 * so it only serves here as the calendar behind the button, and its text stays invisible.
 */
export function DateInput({
  label,
  defaultValue = '',
  onChange,
  name,
  form,
  min = '2000-01-01',
  max,
  readOnly,
  optional,
}: {
  label: string
  defaultValue?: string
  /** An ISO day, or an empty string while the text is not a date. */
  onChange?: (day: string) => void
  name?: string
  form?: string
  min?: string
  max?: string
  readOnly?: boolean
  optional?: boolean
}) {
  const { en } = useLocale()
  const id = useId()
  const [text, setText] = useState(numericDate(defaultValue))
  const input = useRef<HTMLInputElement>(null)
  const day = parseDate(text)
  const error = !text
    ? ''
    : !day
      ? en
        ? 'Enter a date as DD/MM/YYYY.'
        : 'Saisissez une date au format JJ/MM/AAAA.'
      : day < min
        ? (en ? 'Earliest date: ' : 'Date minimale : ') + numericDate(min)
        : max && day > max
          ? (en ? 'Latest date: ' : 'Date maximale : ') + numericDate(max)
          : ''
  useLayoutEffect(() => input.current?.setCustomValidity(error), [error])
  function update(value: string) {
    setText(value)
    onChange?.(parseDate(value) ?? '')
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <span className="date-input">
        <input
          id={id}
          ref={input}
          type="text"
          form={form}
          inputMode="numeric"
          autoComplete="off"
          placeholder={en ? 'DD/MM/YYYY' : 'JJ/MM/AAAA'}
          required={!optional}
          readOnly={readOnly}
          value={text}
          onChange={(e) => update(e.target.value)}
          onBlur={() => day && setText(numericDate(day))}
        />
        {name && <input type="hidden" name={name} form={form} value={day ?? ''} />}
        {!readOnly && (
          <CalendarButton
            min={min}
            max={max}
            form={form}
            value={day && !error ? day : ''}
            label={`${en ? 'Open calendar' : 'Ouvrir le calendrier'} (${label})`}
            onPick={(picked) => update(numericDate(picked))}
          >
            <Icon name="calendar" />
          </CalendarButton>
        )}
      </span>
    </div>
  )
}
