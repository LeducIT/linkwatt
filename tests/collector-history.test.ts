import { describe, expect, it, vi } from 'vitest'
import { addDays, addMonths, daysBetween, eachDate } from '../src/domain/dates'
import { ingest } from '../src/worker/ingest'
import { bundleSource, type Bundle } from '../src/worker/ingest/source'
import { saveSyncSettings } from '../src/worker/sync/settings'
import { measure } from './conso-mock'
import {
  TODAY,
  db,
  at,
  rows,
  network,
  run,
  store,
  storeAll,
  coverage,
  page,
  enedis,
} from './collector-env'

describe('catch-up', () => {
  it(
    'recovers every day of a long outage, days given up by the Worker included',
    { timeout: 30_000 },
    async () => {
      const start = addDays(TODAY, -60)
      const lost = eachDate(start, TODAY)
      await storeAll({ daily: lost, load_curve: lost, max_power: lost })
      await db
        .prepare(
          `INSERT INTO sync_job_day (dataset, date, status, attempts, last_attempt_at)
         SELECT 'load_curve', value, 'missing', 5, '2026-05-01T08:05:00Z' FROM json_each(?1)`,
        )
        .bind(JSON.stringify(lost.slice(0, 40)))
        .run()

      const { calls, fetcher } = network()
      let day = 0
      for (; (await coverage()).datasets.some((d) => d.missingDays > 0); day++) {
        expect(day).toBeLessThan(15)
        expect(await run(fetcher)).toBe(0)
        if (day === 0) {
          // One call each is enough for 60 daily totals.
          expect(calls.filter((call) => call.dataset === 'daily')).toEqual([
            { dataset: 'daily', start, end: TODAY },
          ])
        }
        vi.setSystemTime(at(addDays(TODAY, day + 1)))
        // The Worker's own window is 14 days: the older ones prove that this is not its work.
        await store('daily', TODAY, addDays(TODAY, day + 1))
        await store('max_power', TODAY, addDays(TODAY, day + 1))
        await store('load_curve', TODAY, addDays(TODAY, day + 1))
      }
      expect(calls.filter((call) => call.dataset === 'load_curve')).toHaveLength(9)
    },
  )

  it('treats the gaps of an existing instance as gaps, before any history', async () => {
    await saveSyncSettings(db, { datasets: ['daily'] })
    await store('daily', '2024-08-01', TODAY, ['2025-02-03', '2025-02-04'])
    const { calls, fetcher } = network()
    await run(fetcher)
    expect((await coverage()).of('daily').since).toBe('2024-08-01')
    expect(calls[0].end).toBe('2025-02-05')
    expect(await rows('SELECT lane FROM conso_call ORDER BY created_at, rowid')).toMatchObject([
      { lane: 'gap' },
      { lane: 'backfill' },
      { lane: 'backfill' },
    ])
  })

  it('keeps the day from which gaps are counted', async () => {
    await run(network().fetcher)
    vi.setSystemTime(at('2026-08-01'))
    const later = await coverage()
    expect(later.datasets.map(({ since }) => since)).toEqual(Array(3).fill('2026-05-09'))
  })
})

describe('load curve', () => {
  /** The half-hourly points of a day, with some left out. */
  async function half(date: string, keep: number) {
    const body = measure('load_curve', date, addDays(date, 1)) as { grandeur: { points: object[] }[] }
    body.grandeur[0].points.splice(keep)
    await ingest(db, bundleSource('push', { load_curve: body } as Bundle))
  }

  it.each([
    ['a day of 23 hours', '2026-03-29', 46],
    ['a day of 25 hours', '2025-10-26', 50],
    ['an ordinary day', '2026-05-02', 48],
  ])('counts %s as complete only once it is covered', async (_, date, points) => {
    await storeAll({ load_curve: [date] })
    await db.prepare('DELETE FROM day WHERE date = ?1').bind(date).run()
    await store('daily', date, addDays(date, 1))
    const missing = [{ start: date, end: addDays(date, 1) }]
    await half(date, points - 1)
    expect((await coverage()).of('load_curve').missing).toEqual(missing)
    // A rollup that is late does not matter.
    await half(date, points)
    expect((await coverage()).of('load_curve').missing).toEqual([])
    await db.prepare('UPDATE day SET rollup_rev = 0 WHERE date = ?1').bind(date).run()
    expect((await coverage()).of('load_curve').missing).toEqual([])
    await db
      .prepare('DELETE FROM interval WHERE start_utc IN (SELECT max(start_utc) FROM interval)')
      .run()
    expect((await coverage()).of('load_curve').missing).toEqual(missing)
  })

  it('does not take a load curve for an official daily total', async () => {
    await storeAll({ daily: ['2026-05-02'] })
    await half('2026-05-02', 48)
    expect((await coverage()).of('daily').missing).toEqual([{ start: '2026-05-02', end: '2026-05-03' }])
  })
})

describe('history', () => {
  it('stops at 36 months, or 24 for the load curve', async () => {
    const { of } = await coverage()
    expect(of('daily').from).toBe('2023-05-10')
    expect(of('max_power').from).toBe('2023-05-10')
    expect(of('load_curve').from).toBe('2024-05-10')
  })

  const tooOld = (error_description: string) =>
    enedis(400, { error: 'invalid_request', error_description })

  it('finds the limit of Enedis without losing an available day', async () => {
    await saveSyncSettings(db, { datasets: ['daily'] })
    const limit = addDays(TODAY, -100)
    const { calls, fetcher } = network({
      conso: ({ start }) =>
        start < limit ? tooOld('The start date must be greater than the history deadline.') : undefined,
    })
    for (let day = 1; day <= 12; day++) {
      expect(await run(fetcher)).toBe(0)
      // An older range would be refused too.
      if (day === 1) expect(calls).toHaveLength(1)
      vi.setSystemTime(at(addDays(TODAY, day)))
    }
    const stored = await rows<{ date: string }>(
      'SELECT date FROM day WHERE official_wh > 0 ORDER BY date',
    )
    expect(stored.map(({ date }) => date)).toEqual(eachDate(limit, addDays(TODAY, 11)))
    // Then only the new day is asked for.
    expect(calls.at(-1)).toMatchObject({ start: addDays(TODAY, 10), end: addDays(TODAY, 11) })
    expect(calls.length).toBeLessThanOrEqual(12 + 10)
  })

  it('writes off a single day when the meter is more recent than the range', async () => {
    await saveSyncSettings(db, { datasets: ['max_power'] })
    const { fetcher } = network({
      conso: () => tooOld("The requested period cannot be anterior to the meter's last activation date"),
    })
    expect(await run(fetcher)).toBe(0)
    expect(await rows('SELECT reason, end_exclusive, recheck_on FROM conso_unavailable')).toEqual([
      { reason: 'out_of_history', end_exclusive: addDays(TODAY, -178), recheck_on: null },
    ])
  })

  it('remembers a range without data, checks it once more, then never again', async () => {
    await saveSyncSettings(db, { datasets: ['load_curve'] })
    const start = addMonths(TODAY, -24)
    const empty = eachDate(start, addDays(start, 5))
    await store('load_curve', start, '2027-01-01', empty)
    const { calls, fetcher } = network({
      conso: () =>
        enedis(404, {
          error: 'no_data_found',
          error_description: 'no measure found for this usage point',
        }),
    })
    expect(await run(fetcher)).toBe(0)
    expect(calls).toEqual([{ dataset: 'load_curve', start, end: addDays(start, 5) }])
    expect((await coverage()).of('load_curve')).toMatchObject({ unavailableDays: 5, missingDays: 0 })
    const { of } = await coverage()
    expect(of('load_curve').missing).toEqual([])
    // The window moves on by itself, so look at a wider one: the row is what matters here.
    expect(await rows('SELECT reason, start, recheck_on FROM conso_unavailable')).toEqual([
      { reason: 'no_data', start, recheck_on: addDays(TODAY, 90) },
    ])
    for (const day of [1, 2, 30]) {
      vi.setSystemTime(at(addDays(TODAY, day)))
      await run(fetcher)
    }
    expect(calls).toHaveLength(1)
  })

  it('confirms a range without data for good at the second answer', async () => {
    await saveSyncSettings(db, { datasets: ['daily'] })
    const hole = eachDate('2025-06-01', '2025-06-11')
    await store('daily', addMonths(TODAY, -36), '2027-06-01', hole)
    const { calls, fetcher } = network({
      conso: () => enedis(404, { error: 'no_data_found', error_description: '' }),
    })
    for (const day of [0, 1, 89, 90, 91, 200, 380]) {
      vi.setSystemTime(at(addDays(TODAY, day)))
      expect(await run(fetcher)).toBe(0)
    }
    expect(calls).toHaveLength(2)
    expect(await rows('SELECT recheck_on FROM conso_unavailable')).toEqual([{ recheck_on: null }])
    // An import still fills it.
    await store('daily', '2025-06-01', '2025-06-11')
    expect((await coverage()).of('daily').unavailableDays).toBe(0)
  })

  it.each([
    ['401', () => Response.json({ message: 'no_data_found' }, { status: 401 })],
    ['403', () => enedis(403, { error: 'no_data_found' })],
    ['429', () => enedis(429, { error: 'no_data_found' })],
    ['a redirect', () => new Response(null, { status: 302, headers: { Location: '/' } })],
    ['a page', () => new Response(page, { status: 404 })],
    ['500', () => enedis(500, { error: 'no_data_found' })],
    ['an unknown 400', () => enedis(400, { error: 'invalid_request' })],
    [
      'a network failure',
      () => {
        throw new TypeError('connect ECONNREFUSED conso.boris.sh')
      },
    ],
  ])('does not take %s for missing history', async (_, answer) => {
    await storeAll({ daily: ['2025-01-10'] })
    const { fetcher } = network({ conso: answer })
    expect(await run(fetcher)).toBe(1)
    expect(await rows('SELECT * FROM conso_unavailable')).toEqual([])
    expect((await coverage()).of('daily').missingDays).toBe(1)
  })

  const noData = () => enedis(404, { error: 'no_data_found', error_description: '' })
  const emptySuccess = () => Response.json({ grandeur: [] })

  /** A meter whose load curve only exists on these periods, run once a day. */
  async function loadCurveOn(
    periods: [start: string, end: string][],
    days: number,
    nothing: () => Response,
  ) {
    await saveSyncSettings(db, { datasets: ['load_curve'] })
    const { calls, fetcher } = network({
      conso: ({ start, end }) => {
        const found = periods.find(([first, last]) => first < end && last > start)
        if (!found) return nothing()
        const [first, last] = found
        return Response.json(
          measure('load_curve', first > start ? first : start, last < end ? last : end),
        )
      },
    })
    for (let day = 0; day < days; day++) {
      vi.setSystemTime(at(addDays(TODAY, day)))
      expect(await run(fetcher)).toBe(0)
    }
    const stored = await rows<{ date: string }>('SELECT date FROM day WHERE curve_rev > 0 ORDER BY date')
    return { calls, fetcher, stored: stored.map(({ date }) => date) }
  }

  it.each([
    ['refusals for lack of data', noData],
    ['empty answers', emptySuccess],
  ])('probes a load curve that starts recently every 3 months, on %s', async (_, nothing) => {
    const first = addDays(TODAY, -40)
    const days = 12
    const { calls, fetcher, stored } = await loadCurveOn([[first, '2027-01-01']], days, nothing)
    expect(stored).toEqual(eachDate(first, addDays(TODAY, days - 1)))
    // Week by week, 24 months would take about 100 calls.
    // The week that holds the first day with data is partial: its last days are retried apart.
    const old = calls.filter(({ end }) => end <= addDays(first, -2))
    // 3 weeks without data, then 6 probes. The oldest month is not worth a try.
    expect(old).toHaveLength(9)
    const probes = old.slice(3).map(({ start }) => start)
    probes.slice(1).forEach((start, index) => expect(daysBetween(start, probes[index])).toBe(91))

    // Nothing is left to probe, and the recent days are still asked for.
    for (const day of [days, days + 1]) {
      vi.setSystemTime(at(addDays(TODAY, day)))
      const before = calls.length
      await run(fetcher)
      expect(calls.slice(before)).toEqual([expect.objectContaining({ end: addDays(TODAY, day) })])
    }

    // Once the ranges are due for their last check, the backfill does not go week by week again.
    for (let day = 100; day < 112; day++) {
      vi.setSystemTime(at(addDays(TODAY, day)))
      await run(fetcher)
    }
    const backfills = await rows(
      `SELECT * FROM conso_call WHERE lane = 'backfill' AND date >= '${addDays(TODAY, days)}'`,
    )
    expect(backfills.length).toBeLessThanOrEqual(2)
    const rechecked = await rows('SELECT * FROM conso_unavailable WHERE recheck_on IS NULL')
    expect(rechecked.length).toBeGreaterThan(5)
  })

  it('fills around what a probe finds', { timeout: 60_000 }, async () => {
    const recent = addDays(TODAY, -40)
    const island: [string, string] = [addDays(TODAY, -420), addDays(TODAY, -300)]
    const { calls, stored } = await loadCurveOn([island, [recent, '2027-01-01']], 30, noData)
    expect(stored).toEqual([...eachDate(...island), ...eachDate(recent, addDays(TODAY, 29))])
    expect(calls.length).toBeLessThan(30 + 45)
  })

  it('records an empty answer for an old range only', async () => {
    await saveSyncSettings(db, { datasets: ['daily'] })
    const { fetcher } = network({ conso: emptySuccess })
    expect(await run(fetcher)).toBe(0)
    // The newest call covers yesterday: its data may only be late.
    expect(
      await rows(`SELECT reason FROM conso_unavailable WHERE end_exclusive > '${addDays(TODAY, -30)}'`),
    ).toEqual([])
    expect(await rows('SELECT DISTINCT reason FROM conso_unavailable')).toEqual([{ reason: 'no_data' }])
    expect(await rows('SELECT result FROM conso_call')).toEqual(Array(3).fill({ result: 'no_data' }))
  })

  it('takes points without a value for an empty answer', async () => {
    await saveSyncSettings(db, { datasets: ['daily'], collectorDailyBudget: 1 })
    const { requests, fetcher } = network({
      conso: ({ start, end }) => {
        const body = measure('daily', start, end) as { grandeur: { points: { v: null }[] }[] }
        for (const point of body.grandeur[0].points) point.v = null
        return Response.json(body)
      },
    })
    expect(await run(fetcher)).toBe(0)
    expect(requests).not.toContain('POST /api/ingest/push')
    expect(await rows('SELECT result FROM conso_call')).toEqual([{ result: 'no_data' }])
  })

  it('asks for the recent days first, so that a failing old range cannot stop them', async () => {
    await run(network().fetcher)
    vi.setSystemTime(at(addDays(TODAY, 1)))
    const old = addDays(TODAY, -100)
    const { calls, fetcher } = network({
      conso: ({ end }) => (end < old ? enedis(500, { error: 'server_error' }) : undefined),
    })
    // The history has waited longest, and fails.
    expect(await run(fetcher)).toBe(1)
    expect(calls.map(({ end }) => end < old)).toEqual([false, false, true])
    for (const day of [2, 3, 4]) {
      vi.setSystemTime(at(addDays(TODAY, day)))
      const before = calls.length
      await run(fetcher)
      expect(calls[before].end).toBe(addDays(TODAY, day))
    }
  })

  it('does not fetch what an import or a push already brought', async () => {
    await saveSyncSettings(db, { datasets: ['daily'] })
    await store('daily', '2025-01-01', TODAY)
    const { calls, fetcher } = network()
    await run(fetcher)
    expect(calls[0].end).toBe('2025-01-01')
    expect(calls.every(({ end }) => end <= '2025-01-01')).toBe(true)
  })

  it('paces retry turns by Paris date rather than UTC created_at', async () => {
    await saveSyncSettings(db, { datasets: ['daily'], collectorDailyBudget: 1 })
    // Store recent days so only retry + backfill remain.
    await store('daily', '2026-04-01', '2026-05-15', ['2026-04-15'])
    await db
      .prepare(
        `INSERT INTO sync_job_day (dataset, date, status, last_attempt_at, collector_attempts, collector_next_on)
         VALUES ('daily', '2026-04-15', 'missing', '2026-05-01T08:00:00.000Z', 1, '2026-05-10')`,
      )
      .run()
    // A retry call at 00:30 Paris time on 2026-05-10 has UTC date 2026-05-09.
    await db
      .prepare(
        `INSERT INTO conso_call (id, caller, lane, dataset, start, end_exclusive, date, created_at, expires_at, result)
         VALUES ('r1', 'collector', 'retry', 'daily', '2026-04-10', '2026-04-11', '2026-05-10',
           '2026-05-09T22:30:00.000Z', '2026-05-10T22:00:00.000Z', 'ok')`,
      )
      .run()

    // Two Paris days later (2026-05-12): not yet 3 Paris days since 2026-05-10, so backfill goes first.
    vi.setSystemTime(at('2026-05-12'))
    expect((await coverage()).next[0].lane).toBe('backfill')

    // Three Paris days later (2026-05-13): now it is the retry turn.
    vi.setSystemTime(at('2026-05-13'))
    expect((await coverage()).next[0].lane).toBe('retry')
  })

  it('gives history 3 out of 4 days with 3 datasets while still running recent calls first', async () => {
    const { fetcher } = network()
    for (let day = 0; day < 8; day++) {
      vi.setSystemTime(at(addDays(TODAY, day)))
      expect(await run(fetcher)).toBe(0)
    }
    const historyDays = await rows<{ date: string }>(
      "SELECT DISTINCT date FROM conso_call WHERE lane <> 'recent'",
    )
    expect(historyDays).toHaveLength(6)
    for (const dataset of ['daily', 'load_curve', 'max_power']) {
      const recentDays = await rows<{ date: string }>(
        `SELECT DISTINCT date FROM conso_call WHERE lane = 'recent' AND dataset = '${dataset}'`,
      )
      expect(recentDays).toHaveLength(6)
    }
  })

  it('does not climb above a probe that failed without storing data', async () => {
    await saveSyncSettings(db, { datasets: ['load_curve'] })
    const first = addDays(TODAY, -40)
    await store('load_curve', first, TODAY)
    // 3 silent weeks immediately before `first`: puts backfill into 3-month probing mode.
    await db
      .prepare(
        `INSERT INTO conso_unavailable (dataset, reason, start, end_exclusive, recheck_on)
         VALUES ('load_curve', 'no_data', ?1, ?2, ?3)`,
      )
      .bind(addDays(first, -21), first, addDays(TODAY, 90))
      .run()
    // First probe fails with 500, leaving those days waiting for the rest of the day without data.
    const probeEnd = addDays(first, -21 - 84)
    const failing = network({
      conso: ({ end }) => (end === probeEnd ? enedis(500, { error: 'server_error' }) : undefined),
    })
    expect(await run(failing.fetcher)).toBe(1)
    // Same-day manual re-run must keep probing 3 months further back, not climb above the failed probe.
    const next = (await coverage()).next
    expect(next[0].lane).toBe('backfill')
    expect(next[0].end).toBe(addDays(probeEnd, -91))
  })

  it('backfills a wanted partial load-curve day imported before collector_since', async () => {
    await saveSyncSettings(db, { datasets: ['load_curve'] })
    const start = addMonths(TODAY, -24)
    const partialDay = addDays(TODAY, -120)
    // Establish collector_since at yesterday, then import a complete history except one partial day.
    await store('load_curve', addDays(TODAY, -1), TODAY)
    expect((await coverage()).of('load_curve').since).toBe(addDays(TODAY, -1))
    await store('load_curve', start, addDays(TODAY, -1), [partialDay])
    const body = measure('load_curve', partialDay, addDays(partialDay, 1)) as {
      grandeur: { points: object[] }[]
    }
    body.grandeur[0].points.splice(24)
    await ingest(db, bundleSource('push', { load_curve: body } as Bundle))

    const before = await coverage()
    expect(before.of('load_curve').missingDays).toBe(1)
    expect(before.next).toEqual([
      { dataset: 'load_curve', lane: 'backfill', start: partialDay, end: addDays(partialDay, 1) },
    ])

    expect(await run(network().fetcher)).toBe(0)
    expect((await coverage()).of('load_curve').missingDays).toBe(0)
  })

  it('climbs above a probe whose last day came back empty', async () => {
    await saveSyncSettings(db, { datasets: ['load_curve'], collectorDailyBudget: 1 })
    const first = addDays(TODAY, -40)
    await store('load_curve', first, TODAY)
    // 3 silent weeks immediately before `first` puts backfill into 3-month probing mode.
    await db
      .prepare(
        `INSERT INTO conso_unavailable (dataset, reason, start, end_exclusive, recheck_on)
         VALUES ('load_curve', 'no_data', ?1, ?2, ?3)`,
      )
      .bind(addDays(first, -21), first, addDays(TODAY, 90))
      .run()

    // First probe covers [probeStart, probeEnd); return data on its first 6 days, leaving its last
    // day empty (waiting). Data continues above the probe in [probeEnd, probeEnd + 7).
    const probeEnd = addDays(first, -21 - 84)
    const probeStart = addDays(probeEnd, -7)
    const emptyLastDay = addDays(probeEnd, -1)
    const { calls, fetcher } = network({
      conso: ({ start, end }) => {
        if (start === probeStart && end === probeEnd) {
          return Response.json(measure('load_curve', probeStart, emptyLastDay))
        }
        if (start === probeEnd && end === addDays(probeEnd, 7)) {
          return Response.json(measure('load_curve', start, end))
        }
        return noData()
      },
    })

    // Day 0: runs the probe [probeStart, probeEnd).
    expect(await run(fetcher)).toBe(0)
    expect(calls).toEqual([{ dataset: 'load_curve', start: probeStart, end: probeEnd }])

    // Day 1: must climb to [probeEnd, probeEnd + 7) even though `emptyLastDay` is waiting.
    await store('load_curve', TODAY, addDays(TODAY, 1))
    vi.setSystemTime(at(addDays(TODAY, 1)))
    expect((await coverage()).next).toEqual([
      { dataset: 'load_curve', lane: 'backfill', start: probeEnd, end: addDays(probeEnd, 7) },
    ])
    expect(await run(fetcher)).toBe(0)
    const climbed = await rows<{ date: string }>(
      `SELECT date FROM day WHERE curve_rev > 0 AND date >= '${probeEnd}' AND date < '${addDays(probeEnd, 7)}' ORDER BY date`,
    )
    expect(climbed.map(({ date }) => date)).toEqual(eachDate(probeEnd, addDays(probeEnd, 7)))
  })
})
