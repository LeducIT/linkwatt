// The only file of the collector that writes anything. Its output can be public, for instance in
// GitHub Actions: a line is one of the sentences below, and nothing else can be printed. Do not add
// a parameter, a dataset, a date, a count or an error to them. docs/sync.md explains each one.

export const messages = {
  notConfigured: 'collector not configured',
  incomplete: 'configuration incomplete',
  invalid: 'configuration invalid',

  ok: 'sync ok',
  nothing: 'nothing to fetch',
  paused: 'collector paused',
  budgetUsed: 'daily budget used',
  busy: 'another call is pending',
  alreadyAsked: 'already asked today',
  backOff: 'back-off active',
  workerBan: 'worker ban active',

  coverageFailed: 'coverage failed',
  reservationFailed: 'reservation failed',
  pushFailed: 'push failed',
  outcomeFailed: 'outcome not recorded',
  unreachable: 'instance unreachable',
  redirected: 'instance redirected the request',
  tokenRefused: 'push token refused',
  otherMeter: 'meter mismatch',

  upstreamRefused: 'upstream refused',
  upstreamToken: 'upstream token refused',
  upstreamFailed: 'upstream failed',
  upstreamUnreachable: 'upstream unreachable',
  upstreamInvalid: 'upstream data invalid',

  runtimeWarning: 'runtime warning',
  interrupted: 'run interrupted',
  unexpected: 'unexpected error',
} as const

export type Message = keyof typeof messages
/** Prints one message. Of an HTTP status, only the class is shown: `4xx` for 403. */
export type Log = (message: Message, status?: number) => void
export type Write = (line: string) => void

const toStdout: Write = (line) => console.log(line)

export function createLog(write: Write = toStdout): Log {
  return (message, status) => {
    // The types already forbid it. This holds even if a caller works around them.
    const text = Object.hasOwn(messages, message) ? messages[message] : messages.unexpected
    const known = Number.isInteger(status) && status! >= 100 && status! <= 599
    write(known ? `${text} (${Math.floor(status! / 100)}xx)` : text)
  }
}

/**
 * Asks GitHub Actions to hide values, should anything else print them. The runner reads these
 * commands and does not show them, so they must never be written anywhere else.
 */
export function maskInActions(values: string[], write: Write = toStdout): void {
  for (const value of values) {
    const escaped = value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
    write(`::add-mask::${escaped}`)
  }
}
