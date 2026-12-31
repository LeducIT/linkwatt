import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { migrate, startWorker } from './worker-env'

let worker: Awaited<ReturnType<typeof startWorker>>
let db: D1Database
beforeEach(async () => {
  worker = await startWorker()
  db = worker.db
}, 60_000)
afterEach(() => worker?.stop())

const run = (sql: string) => db.prepare(sql).run()
const rows = async (sql: string) => (await db.prepare(sql).all()).results
const schema = () =>
  rows("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf%' ESCAPE '\\' ORDER BY name")

/** What the v1 Worker writes, statement for statement. The values are invented. */
const v1Writes = [
  "INSERT INTO settings (key, value) VALUES ('tariff', 'hphc') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  "INSERT INTO daily (date, wh, updated_at) VALUES ('2026-05-01', 6000, 'now') ON CONFLICT(date) DO UPDATE SET wh = excluded.wh",
  "INSERT INTO load_point (ts, watts, step, nature, updated_at) VALUES ('2026-05-01 01:00:00', 400, 'PT60M', 'B', 'now') ON CONFLICT(ts) DO UPDATE SET watts = excluded.watts",
  "INSERT INTO max_power (date, va, measured_at, updated_at) VALUES ('2026-05-01', 2000, '2026-05-01 19:00:00', 'now') ON CONFLICT(date) DO UPDATE SET va = excluded.va",
  "INSERT INTO weather (date, tmean, tmin, tmax) VALUES ('2026-05-01', 12, 8, 16) ON CONFLICT(date) DO UPDATE SET tmean = excluded.tmean",
  "INSERT INTO tempo (date, color) VALUES ('2026-05-01', 'blue') ON CONFLICT(date) DO UPDATE SET color = excluded.color",
  "UPDATE sync_state SET last_status = 'ok' WHERE id = 1",
]
const v1Tables = ['settings', 'daily', 'load_point', 'max_power', 'weather', 'tempo', 'sync_state']

describe('upgrading a v1 database', () => {
  it('ends with the same schema as a fresh one', async () => {
    await migrate(db)
    const fresh = await schema()
    const other = await startWorker()
    try {
      db = other.db
      await migrate(db, 0, 1)
      for (const sql of v1Writes) await run(sql)
      await migrate(db, 1)
      expect(await schema()).toEqual(fresh)
    } finally {
      await other.stop()
    }
  })

  it('loses no v1 row and still accepts every v1 write', async () => {
    await migrate(db, 0, 1)
    for (const sql of v1Writes) await run(sql)
    const dump = () => Promise.all(v1Tables.map((table) => rows('SELECT * FROM ' + table)))
    const before = await dump()
    await migrate(db, 1)
    expect(await dump()).toEqual(before)
    for (const sql of v1Writes) await run(sql)
  })

  it('upgrades a v1+0002 database cleanly to 0004 without losing rows', async () => {
    await migrate(db)
    const fresh = await schema()
    const other = await startWorker()
    try {
      db = other.db
      await migrate(db, 0, 2)
      for (const sql of v1Writes) await run(sql)
      await run(
        "INSERT INTO day (date, official_wh, expected_minutes) VALUES ('2026-05-01', 6100, 1440)",
      )
      await migrate(db, 2)
      expect(await schema()).toEqual(fresh)
      expect(await rows('SELECT date, official_wh FROM day')).toEqual([
        { date: '2026-05-01', official_wh: 6100 },
      ])
    } finally {
      await other.stop()
    }
  })
})

describe('schema', () => {
  beforeEach(() => migrate(db))

  it('starts with one idle job per dataset', async () => {
    expect(await rows('SELECT dataset, status, backfill_done FROM sync_job')).toEqual(
      ['daily', 'load_curve', 'max_power', 'tempo', 'weather'].map((dataset) => ({
        dataset,
        status: 'idle',
        backfill_done: 0,
      })),
    )
  })

  it('still takes what the Worker before the collector writes', async () => {
    const reserve = `INSERT INTO api_budget (service, date, used) SELECT 'conso', '2026-05-10', 1
      WHERE NOT EXISTS (SELECT 1 FROM sync_job WHERE dataset = 'daily' AND blocked_until > '2026-05-10')
      ON CONFLICT (service, date) DO UPDATE SET used = used + 1 WHERE used < 3 RETURNING used`
    expect(await rows(reserve)).toEqual([{ used: 1 }])
    await run(`INSERT INTO sync_job_day (dataset, date, status, attempts, last_attempt_at, last_error)
      VALUES ('daily', '2026-05-09', 'missing', 1, '2026-05-10', NULL)
      ON CONFLICT (dataset, date) DO UPDATE SET attempts = attempts + excluded.attempts`)
    await run(`UPDATE sync_job SET blocked_until = '2026-05-17', blocked_reason = 'HTTP 403',
      block_count = block_count + 1`)
    expect(await rows(reserve)).toEqual([])
  })

  it('prefers the official total and reports coverage', async () => {
    await run(`INSERT INTO day (date, official_wh, curve_wh, covered_minutes, expected_minutes) VALUES
      ('2026-05-01', 6100, 3000, 720, 1440), ('2026-05-02', NULL, 6000, 1440, 1440)`)
    expect(await rows('SELECT total_wh, coverage, cost_eur FROM day ORDER BY date')).toEqual([
      { total_wh: 6100, coverage: 0.5, cost_eur: null },
      { total_wh: 6000, coverage: 1, cost_eur: null },
    ])
  })

  it('versions tariffs with several off-peak ranges to the minute', async () => {
    await run(
      "INSERT INTO tariff VALUES (1, '2026-01-01', 'hphc', 9, 10), (2, '2026-08-01', 'hphc', 6, 10)",
    )
    await run("INSERT INTO tariff_price VALUES (1, 'hp', 2), (1, 'hc', 1)")
    await run('INSERT INTO tariff_off_peak VALUES (1, 1350, 390), (1, 750, 870), (2, 0, 480)')
    await run('DELETE FROM tariff WHERE id = 1')
    expect(await rows('SELECT * FROM tariff_price')).toEqual([])
    expect(await rows('SELECT * FROM tariff_off_peak')).toEqual([
      { tariff_id: 2, start_minute: 0, end_minute: 480 },
    ])
  })

  it('holds one billing plan, whose instalments go with it', async () => {
    const insert = `INSERT INTO billing_plan (id, period_start, true_up_date, estimated_kwh)
      VALUES (1, '2026-01-01', '2027-01-01', 3000)`
    await run(insert)
    await run("INSERT INTO billing_instalment VALUES (1, '2026-01-05', 50, NULL)")
    expect(await rows('SELECT supplier, warning_multiple, usage_since FROM billing_plan')).toEqual([
      { supplier: null, warning_multiple: 2, usage_since: null },
    ])
    await expect(run(insert.replace('(1,', '(2,'))).rejects.toThrow(/constraint/i)
    await expect(
      run("INSERT INTO billing_instalment VALUES (1, '2026-02-05', 0, NULL)"),
    ).rejects.toThrow(/constraint/i)
    await run('DELETE FROM billing_plan')
    expect(await rows('SELECT * FROM billing_instalment')).toEqual([])
  })

  it('leaves existing tokens without the billing scope', async () => {
    await run(`INSERT INTO api_token (id, name, token_prefix, token_hash, scope, created_at)
      VALUES ('t', 'Old', 'lw_123456789', '${'a'.repeat(64)}', 'push', '2026-05-01T00:00:00Z')`)
    expect(await rows('SELECT scope, billing FROM api_token')).toEqual([{ scope: 'push', billing: 0 }])
  })

  it.each([
    ['an unaligned interval', 'INSERT INTO interval VALUES (1800, 60, 1)'],
    ['a negative reading', 'INSERT INTO interval VALUES (3600, 60, -1)'],
    ['a malformed day', "INSERT INTO day (date, expected_minutes) VALUES ('01/05/2026', 1440)"],
    ['an unknown tariff kind', "INSERT INTO tariff VALUES (1, '2026-01-01', 'ejp', 9, 10)"],
    ['a price without a tariff', "INSERT INTO tariff_price VALUES (9, 'hp', 1)"],
    ['an unknown dataset', "INSERT INTO sync_job (dataset) VALUES ('gas')"],
    [
      'an unknown api_token scope',
      `INSERT INTO api_token (id, name, token_prefix, token_hash, scope, created_at)
       VALUES ('t1', 'Test', 'lw_123456789', '${'a'.repeat(64)}', 'admin', '2026-05-01T00:00:00Z')`,
    ],
    [
      'a blank api_token name',
      `INSERT INTO api_token (id, name, token_prefix, token_hash, scope, created_at)
       VALUES ('t2', '   ', 'lw_123456789', '${'b'.repeat(64)}', 'read', '2026-05-01T00:00:00Z')`,
    ],
    [
      'a short api_token hash',
      `INSERT INTO api_token (id, name, token_prefix, token_hash, scope, created_at)
       VALUES ('t3', 'Short', 'lw_123456789', 'deadbeef', 'read', '2026-05-01T00:00:00Z')`,
    ],
    [
      'a non-hex api_token hash',
      `INSERT INTO api_token (id, name, token_prefix, token_hash, scope, created_at)
       VALUES ('t4', 'NonHex', 'lw_123456789', '${'z'.repeat(64)}', 'push', '2026-05-01T00:00:00Z')`,
    ],
  ])('rejects %s', async (_, sql) => {
    await expect(run(sql)).rejects.toThrow(/constraint/i)
  })
})
