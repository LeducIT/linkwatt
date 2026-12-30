import { meterDatasets } from '../../domain/readings'
import { addDays, parisToday } from '../../domain/dates'
import type { Bindings } from '../auth/middleware'
import { callsUsed, type Caller } from './budget'
import { collectorStatus } from './collector'
import { readConsoConfig } from './conso'
import { gapWindow, loadDayStates, MAX_DAY_ATTEMPTS } from './days'
import { loadSyncSettings } from './settings'

type JobRow = {
  dataset: string
  status: 'idle' | 'ok' | 'error'
  source: string | null
  last_attempt_at: string | null
  last_success_at: string | null
  last_error: string | null
  blocked_until: string | null
  blocked_reason: string | null
  blocked_by: Caller | null
  block_count: number
}

/** What a dashboard needs to explain missing data. Never holds the PRM or the token. */
export async function syncStatus(env: Bindings, now = new Date()) {
  const db = env.DB
  const today = parisToday(now)
  const window = gapWindow(today)
  const settings = await loadSyncSettings(db)
  const { results: jobs } = await db.prepare('SELECT * FROM sync_job ORDER BY dataset').all<JobRow>()
  const used = await callsUsed(db, 'conso', now)
  const days = await loadDayStates(db, settings.datasets, window)
  const meter = jobs.find((job) => job.dataset === meterDatasets[0])
  const { missing } = readConsoConfig(env)
  return {
    configured: missing.length === 0,
    missingConfig: missing,
    settings,
    budget: {
      date: today,
      limit: settings.consoDailyBudget,
      used,
      remaining: Math.max(0, settings.consoDailyBudget - used),
    },
    ban: {
      active: Boolean(meter?.blocked_until && meter.blocked_until > now.toISOString()),
      until: meter?.blocked_until ?? null,
      reason: meter?.blocked_reason ?? null,
      // Earlier versions did not record it, and only the Worker called then.
      by: meter?.blocked_until ? (meter.blocked_by ?? 'worker') : null,
      count: meter?.block_count ?? 0,
    },
    collector: await collectorStatus(db, now),
    datasets: jobs.map((job) => ({
      dataset: job.dataset,
      status: job.status,
      source: job.source,
      lastAttemptAt: job.last_attempt_at,
      lastSuccessAt: job.last_success_at,
      lastError: job.last_error,
    })),
    gaps: {
      from: window.start,
      to: addDays(window.endExclusive, -1),
      days: days
        .filter((day) => day.state !== 'ok')
        .map((day) => ({ ...day, abandoned: day.attempts >= MAX_DAY_ATTEMPTS })),
    },
  }
}
