import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/redact.mjs', import.meta.url))

function redact(input: string, env: Record<string, string>): string {
  return execFileSync(process.execPath, [script], { input, env, encoding: 'utf8' })
}

const env = {
  CLOUDFLARE_ACCOUNT_ID: 'abcdef0123456789abcdef0123456789',
  D1_DATABASE_ID: '12345678-90ab-cdef-1234-567890abcdef\n',
}

describe('scripts/redact.mjs', () => {
  it('hides the account and database ids, whatever their case', () => {
    const output = redact(
      'A request to /accounts/abcdef0123456789abcdef0123456789/d1/database/12345678-90ab-cdef-1234-567890abcdef/query failed.\n' +
        'Executing on remote database linkwatt (12345678-90AB-CDEF-1234-567890ABCDEF): 12345678-90ab-cdef-1234-567890abcdef\n',
      env,
    )
    expect(output).toBe(
      'A request to /accounts/***/d1/database/***/query failed.\n' +
        'Executing on remote database linkwatt (***): ***\n',
    )
  })

  it('hides email addresses and keeps package versions', () => {
    expect(redact("someone@example.com's Account, wrangler@4.177.0", env)).toBe(
      "***'s Account, wrangler@4.177.0\n",
    )
  })

  it('leaves the output unchanged without ids', () => {
    expect(redact('Uploaded linkwatt\n\n  done', {})).toBe('Uploaded linkwatt\n\n  done\n')
  })
})
