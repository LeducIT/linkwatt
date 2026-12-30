import { describe, expect, it, vi } from 'vitest'
import { addDays } from '../src/domain/dates'
import { METER_HEADER } from '../src/domain/meter'
import worker from '../src/worker'
import { ingest } from '../src/worker/ingest'
import { runDailySync } from '../src/worker/sync'
import { ignoreWorkerBan } from '../src/worker/sync/budget'
import { saveSyncSettings } from '../src/worker/sync/settings'
import { syncStatus } from '../src/worker/sync/status'
import { PRM } from './conso-mock'
import {
  ORIGIN,
  CONSO_TOKEN,
  TODAY,
  db,
  env,
  pushToken,
  fingerprint,
  logs,
  at,
  used,
  network,
  run,
  page,
} from './collector-env'

describe('shared budget', () => {
  const workerEnv = () => ({ ...env, CONSO_API_TOKEN: CONSO_TOKEN, CONSO_PRM: PRM })
  const reserve = (body: object = {}) =>
    worker.fetch(
      new Request(`${ORIGIN}/api/ingest/reserve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pushToken}`,
          'Content-Type': 'application/json',
          [METER_HEADER]: fingerprint,
        },
        body: JSON.stringify({
          dataset: 'daily',
          start: '2026-05-01',
          end: '2026-05-02',
          lane: 'gap',
          ...body,
        }),
      }),
      env,
    )

  it('never exceeds three calls with the Worker, in either order', async () => {
    const theirs = network()
    await saveSyncSettings(db, { consoDailyBudget: 2 })
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    const ours = network()
    expect(await run(ours.fetcher)).toBe(0)
    expect([theirs.calls.length, ours.calls.length]).toEqual([2, 1])
    await saveSyncSettings(db, { consoDailyBudget: 3 })
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    expect(theirs.calls).toHaveLength(2)
    expect(await used()).toBe(3)

    vi.setSystemTime(at(addDays(TODAY, 1)))
    await run(ours.fetcher)
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    expect([theirs.calls.length, ours.calls.length]).toEqual([2, 4])
  })

  it('collects while the Worker is paused, and can be paused on its own', async () => {
    await saveSyncSettings(db, { consoDailyBudget: 0 })
    const theirs = network()
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    const ours = network()
    expect(await run(ours.fetcher)).toBe(0)
    expect([theirs.calls.length, ours.calls.length]).toEqual([0, 3])

    vi.setSystemTime(at(addDays(TODAY, 1)))
    await saveSyncSettings(db, { collectorDailyBudget: 0 })
    expect(await run(ours.fetcher)).toBe(0)
    expect(ours.calls).toHaveLength(3)
    expect(await (await reserve()).json()).toEqual({ error: 'paused' })
  })

  it('grants one of many simultaneous reservations, and holds the Worker back meanwhile', async () => {
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        reserve({ start: `2026-04-0${i + 1}`, end: `2026-04-0${i + 2}` }),
      ),
    )
    expect(answers.map(({ status }) => status).sort()).toEqual([201, ...Array(7).fill(409)])
    expect(await used()).toBe(1)
    const theirs = network()
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    expect(theirs.calls).toEqual([])
  })

  it('cannot start while a call of the Worker is in progress', async () => {
    let during: unknown
    const theirs = network({
      conso: async () => {
        during ??= await (await reserve()).json()
        return undefined
      },
    })
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    expect(during).toEqual({ error: 'busy' })
  })

  it('makes no call when the reservation is refused, fails or gets lost', async () => {
    for (const [index, lose] of [
      async () => Response.json({ error: 'budget_used' }, { status: 409 }),
      async () => new Response('oops', { status: 500 }),
      async (forward: () => Promise<Response>) => {
        await forward()
        throw new TypeError('socket closed')
      },
    ].entries()) {
      const { calls, requests, fetcher } = network({
        instance: (path, forward) => (path.endsWith('/reserve') ? lose(forward) : undefined),
      })
      expect(await run(fetcher)).toBe(index === 0 ? 0 : 1)
      expect(calls).toEqual([])
      expect(requests.filter((request) => request.endsWith('/reserve'))).toHaveLength(1)
    }
    // The lost one counts, and holds the others back until tomorrow.
    expect(await used()).toBe(1)
    const { calls, fetcher } = network()
    expect(await run(fetcher)).toBe(0)
    expect(calls).toEqual([])
    vi.setSystemTime(at(addDays(TODAY, 1)))
    await run(fetcher)
    expect(calls).toHaveLength(3)
  })

  it('waits for tomorrow when a run dies during its call', async () => {
    const dead = network({
      conso: () => new Response(page, { status: 403 }),
      instance: (path) => {
        if (path.endsWith('/outcome')) throw new Error('killed')
        return undefined
      },
    })
    expect(await run(dead.fetcher)).toBe(1)
    expect(logs.at(-1)).toContain('could not record it')
    const next = network()
    expect(await run(next.fetcher)).toBe(0)
    expect(next.calls).toEqual([])
    expect(await syncStatus(env, new Date())).toMatchObject({ ban: { active: false } })
  })

  it.each([
    ['too many days of load curve', { dataset: 'load_curve', start: '2026-05-01', end: '2026-05-09' }],
    ['too many daily totals', { start: '2025-11-01', end: '2026-05-01' }],
    ['a range backwards', { start: '2026-05-03', end: '2026-05-02' }],
    ['today', { end: '2026-05-11' }],
    ['days before the history', { start: '2023-05-09', end: '2023-05-11' }],
    ['an invalid date', { start: '2026-02-30' }],
    ['an unknown dataset', { dataset: 'gas' }],
    ['an unknown field', { limit: 9 }],
  ])('refuses %s without counting a call', async (_, body) => {
    expect((await reserve(body)).status).toBe(400)
    expect(await used()).toBeNull()
  })

  it('refuses a dataset that is not selected, and days already asked for today', async () => {
    await saveSyncSettings(db, { datasets: ['daily'] })
    expect(await (await reserve({ dataset: 'max_power' })).json()).toEqual({ error: 'dataset_disabled' })
    const { id } = (await (await reserve()).json()) as { id: string }
    await db.prepare("UPDATE conso_call SET result = 'ok' WHERE id = ?1").bind(id).run()
    expect(await (await reserve()).json()).toEqual({ error: 'already_asked' })
  })
})

describe('refusals', () => {
  const workerEnv = () => ({ ...env, CONSO_API_TOKEN: CONSO_TOKEN, CONSO_PRM: PRM })

  it.each([
    ['a 403', () => new Response(page, { status: 403 })],
    ['a 429', () => Response.json({ message: 'Trop de requêtes' }, { status: 429 })],
    ['a redirect', () => new Response(null, { status: 302, headers: { Location: '/challenge' } })],
    ['a page in place of JSON', () => new Response('<html>Just a moment...</html>')],
  ])('stops both callers after %s', async (_, answer) => {
    const { calls, fetcher } = network({ conso: answer })
    expect(await run(fetcher)).toBe(1)
    expect(calls).toHaveLength(1)
    expect((await syncStatus(env, new Date())).ban).toEqual({
      active: true,
      until: new Date(at(TODAY).getTime() + 7 * 86_400_000).toISOString(),
      reason: expect.stringMatching(/^HTTP \d{3} : refus signalé par le collecteur externe$/),
      by: 'collector',
      count: 1,
    })

    // The run where it happened has failed. The next ones say it without failing.
    vi.setSystemTime(at(addDays(TODAY, 1)))
    const theirs = network()
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    expect(await run(fetcher)).toBe(0)
    expect(logs.at(-1)).toContain('back-off is in force')
    expect([calls.length, theirs.calls.length]).toEqual([1, 0])

    // One try after the wait, then twice as long.
    vi.setSystemTime(at(addDays(TODAY, 8)))
    expect(await run(fetcher)).toBe(1)
    expect(calls).toHaveLength(2)
    const { ban } = await syncStatus(env, new Date())
    expect(ban).toMatchObject({ until: at(addDays(TODAY, 22)).toISOString(), count: 2 })
  })

  it.each([
    ['401', () => Response.json({ message: 'Token' }, { status: 401 })],
    ['502', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['data that cannot be read', () => Response.json({ grandeur: 'none' })],
    ['another meter', () => Response.json({ idPrm: '11111111111111', grandeur: [] })],
  ])('stops the run at %s, without a ban', async (_, answer) => {
    const { calls, fetcher } = network({ conso: answer })
    expect(await run(fetcher)).toBe(1)
    expect(calls).toHaveLength(1)
    const status = await syncStatus(env, new Date())
    expect(status.ban.active).toBe(false)
    expect(status.datasets[0]).toMatchObject({ status: 'error', source: 'collector' })
    // The other datasets go first the next day.
    vi.setSystemTime(at(addDays(TODAY, 1)))
    const next = network()
    await run(next.fetcher)
    expect(next.calls.map(({ dataset }) => dataset)).toEqual(['load_curve', 'max_power', 'daily'])
  })

  it('needs the owner to start despite a ban of the Worker, which stays banned', async () => {
    // As an earlier version recorded it: without `blocked_by`.
    const until = '2026-05-17T08:05:00.000Z'
    await db
      .prepare("UPDATE sync_job SET blocked_until = ?1, blocked_reason = 'HTTP 403', block_count = 1")
      .bind(until)
      .run()
    const ours = network()
    expect(await run(ours.fetcher)).toBe(1)
    expect(logs.at(-1)).toContain('the owner can allow it')
    expect(ours.calls).toEqual([])

    expect(await ignoreWorkerBan(db, new Date())).toBe(true)
    expect(await run(ours.fetcher)).toBe(0)
    expect(ours.calls).toHaveLength(3)
    expect((await syncStatus(env, new Date())).ban).toMatchObject({ active: true, until, count: 1 })
    vi.setSystemTime(at(addDays(TODAY, 1)))
    const theirs = network()
    await runDailySync(workerEnv(), new Date(), theirs.conso)
    expect(theirs.calls).toEqual([])

    // The choice does not cover a refusal that the collector receives.
    const refused = network({ conso: () => new Response(page, { status: 403 }) })
    expect(await run(refused.fetcher)).toBe(1)
    vi.setSystemTime(at(addDays(TODAY, 2)))
    expect(await run(refused.fetcher)).toBe(0)
    expect(refused.calls).toHaveLength(1)
    expect(await ignoreWorkerBan(db, new Date())).toBe(false)
    expect((await syncStatus(env, new Date())).ban).toMatchObject({ by: 'collector', count: 2 })
  })

  it('does not cover the next ban of the Worker either, nor forget it after a success', async () => {
    const refuse = network({ conso: () => new Response(page, { status: 403 }) })
    await runDailySync(workerEnv(), new Date(), refuse.conso)
    await ignoreWorkerBan(db, new Date())
    vi.setSystemTime(at(addDays(TODAY, 8)))
    expect(await run(network().fetcher)).toBe(0)
    expect((await syncStatus(env, new Date())).ban).toMatchObject({ active: false, count: 1 })
    vi.setSystemTime(at(addDays(TODAY, 9)))
    await runDailySync(workerEnv(), new Date(), refuse.conso)
    expect((await syncStatus(env, new Date())).ban).toMatchObject({
      active: true,
      by: 'worker',
      count: 2,
    })
    expect(await run(network().fetcher)).toBe(1)
  })
})
