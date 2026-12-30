// Keeps identifiers out of the deployment log: `command 2>&1 | node scripts/redact.mjs`.
// Replaces the values of CLOUDFLARE_ACCOUNT_ID and D1_DATABASE_ID, and email addresses, which
// Wrangler can print inside account names after an authentication error.
import { createInterface } from 'node:readline'

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const patterns = [
  ...[process.env.CLOUDFLARE_ACCOUNT_ID, process.env.D1_DATABASE_ID]
    .map((value) => value?.trim())
    .filter(Boolean)
    .map((value) => new RegExp(escape(value), 'gi')),
  /[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/gi,
]

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  console.log(patterns.reduce((text, pattern) => text.replace(pattern, '***'), line))
}
