import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createLog, messages, type Message } from '../scripts/collector-log'
import { meterFingerprint } from '../src/domain/meter'
import { allowedMessages, fakeSecrets, isAllowed, privateParts, scenarios } from './collector-scenarios'

// The logs of a public repository are public. These tests read what the real process prints.

let dir: string
let fingerprint: string
beforeAll(async () => {
  fingerprint = await meterFingerprint(fakeSecrets.CONSO_PRM)
  // No node_modules here, nor in any parent folder.
  dir = mkdtempSync(join(tmpdir(), 'linkwatt-collector-'))
  for (const path of ['package.json', 'src', 'scripts']) {
    cpSync(path, join(dir, path), { recursive: true })
  }
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Runs the script on plain Node, and returns everything it wrote. */
function collector(environment: Record<string, string>, scenario?: string, cwd = dir) {
  const network = pathToFileURL(resolve('tests/collector-scenarios.ts')).href
  const args = scenario ? ['--import', network, 'scripts/collector.ts'] : ['scripts/collector.ts']
  const env = { PATH: process.env.PATH, ...environment, COLLECTOR_SCENARIO: scenario }
  return new Promise<{ code: unknown; lines: string[] }>((done) => {
    execFile(process.execPath, args, { cwd, env, timeout: 30_000 }, (error, stdout, stderr) => {
      const text = stdout + stderr
      done({ code: error ? error.code : 0, lines: text === '' ? [] : text.trimEnd().split('\n') })
    })
  })
}

function expectNothingPrivate(lines: string[]) {
  const text = lines.join('\n')
  for (const part of [...privateParts, fingerprint]) expect(text).not.toContain(part)
  expect(lines.filter((line) => !isAllowed(line))).toEqual([])
}

describe('the output of the process', () => {
  it.concurrent.each(Object.entries(scenarios))('%s', async (name, { output, code }) => {
    const result = await collector(fakeSecrets, name)
    expect(result).toEqual({ code, lines: output })
    expectNothingPrivate(result.lines)
  })

  it.concurrent.each<[string, Record<string, string>, string, number]>([
    ['no secret', {}, 'collector not configured', 0],
    ['empty secrets', { CONSO_PRM: '', LINKWATT_URL: ' ' }, 'collector not configured', 0],
    ['one secret', { CONSO_PRM: fakeSecrets.CONSO_PRM }, 'configuration incomplete', 1],
    ['one missing', { ...fakeSecrets, LINKWATT_URL: '' }, 'configuration incomplete', 1],
    [
      'an invalid address',
      { ...fakeSecrets, LINKWATT_URL: 'https://Camille:4321@linkwatt.example.com' },
      'configuration invalid',
      1,
    ],
    [
      'a token on two lines',
      { ...fakeSecrets, CONSO_API_TOKEN: 'fake-conso-token\nCamille Example' },
      'configuration invalid',
      1,
    ],
  ])('with %s', async (_, environment, line, code) => {
    // The fake network of a failing scenario: a request would change the output.
    const result = await collector(environment, 'coverage: network error')
    expect(result).toEqual({ code, lines: [line] })
    expectNothingPrivate(result.lines)
  })

  it('runs without any installed package, and without the fake network', async () => {
    expect(await collector({})).toEqual({ code: 0, lines: ['collector not configured'] })
  })

  it('says nothing about a file that cannot be loaded', async () => {
    const broken = mkdtempSync(join(tmpdir(), 'linkwatt-broken-'))
    try {
      cpSync(dir, broken, { recursive: true })
      rmSync(join(broken, 'src/domain/bundle.ts'))
      const result = await collector(fakeSecrets, 'a successful run', broken)
      expect(result).toEqual({ code: 1, lines: ['unexpected error'] })
    } finally {
      rmSync(broken, { recursive: true, force: true })
    }
  })

  it.each(['a successful run', 'Conso: 403 page'])(
    'in GitHub Actions, only adds the masking commands: %s',
    async (name) => {
      const { code, lines } = await collector({ ...fakeSecrets, GITHUB_ACTIONS: 'true' }, name)
      const masks = [
        // The runner decodes %25.
        'fake-conso-token%2541',
        fakeSecrets.CONSO_PRM,
        fakeSecrets.LINKWATT_PUSH_TOKEN,
        fakeSecrets.LINKWATT_URL,
        'linkwatt.example.com',
        fingerprint,
      ].map((value) => `::add-mask::${value}`)
      expect(lines).toEqual([...masks, ...scenarios[name].output])
      expect(code).toBe(scenarios[name].code)
    },
  )
})

describe('the logger', () => {
  it('knows the allowed messages only', () => {
    expect(Object.values(messages).toSorted()).toEqual(allowedMessages.toSorted())
  })

  it('prints nothing else, whatever it is given', () => {
    const lines: string[] = []
    const log = createLog((line) => lines.push(line))
    log('pushFailed', 503)
    log('pushFailed', 0)
    log('pushFailed', 4321)
    log('pushFailed', 'Camille Example' as unknown as number)
    for (const message of ['Camille Example', 'toString', '__proto__']) log(message as Message)
    const failed = 'push failed'
    expect(lines).toEqual([
      `${failed} (5xx)`,
      failed,
      failed,
      failed,
      ...Array(3).fill('unexpected error'),
    ])
  })

  it('is the only way out of the scripts', () => {
    const outputs =
      /console\.|process\.std|node:fs|GITHUB_(OUTPUT|ENV|STEP_SUMMARY|PATH)|_rawDebug|debuglog/
    for (const file of ['scripts/collector.ts', 'scripts/collector-run.ts']) {
      expect(readFileSync(file, 'utf8')).not.toMatch(outputs)
    }
    const log = readFileSync('scripts/collector-log.ts', 'utf8')
    expect(log.match(new RegExp(outputs, 'g'))).toEqual(['console.'])
  })
})

describe('the workflow', () => {
  const text = readFileSync('.github/workflows/collect.yml', 'utf8').replace(/^\s*#.*$/gm, '')

  it('publishes nothing, and turns no trace on', () => {
    expect(text).not.toMatch(
      /upload-artifact|actions\/cache|^\s*cache:|GITHUB_|outputs:|set -\w*x|bash -\w*x|DEBUG|NODE_OPTIONS|--trace|--inspect/m,
    )
    // One command, and the secrets only reach its environment.
    expect(text.match(/run:.*/g)).toEqual(['run: node scripts/collector.ts'])
    expect(text.match(/secrets\.\w+/g)).toHaveLength(4)
    expect(text.split('run: node')[0]).not.toContain('secrets.')
  })
})
