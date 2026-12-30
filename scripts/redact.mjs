// Keeps identifiers out of the deployment log: `command 2>&1 | node scripts/redact.mjs`.
// Replaces the values of CLOUDFLARE_ACCOUNT_ID and D1_DATABASE_ID, and email addresses.
// After an authentication error, Wrangler also prints a `whoami` report with account names, the ids
// of other accounts and membership roles. It comes after the error, so the output is cut there.
import { createInterface } from 'node:readline'

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const patterns = [
  ...[process.env.CLOUDFLARE_ACCOUNT_ID, process.env.D1_DATABASE_ID]
    .map((value) => value?.trim())
    .filter(Boolean)
    .map((value) => new RegExp(escape(value), 'gi')),
  /[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/gi,
]

let hidden = false

// The input is read to its end even once hidden, so that the command never hits a closed pipe.
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (hidden) continue
  hidden = line.includes('Getting User settings...')
  console.log(
    hidden
      ? "(Wrangler's account report is hidden)"
      : patterns.reduce((text, pattern) => text.replace(pattern, '***'), line),
  )
}
