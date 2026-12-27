import type { AgentLimitWindow, AgentLimits } from './protocol'
import { object, string, type Json } from './json'

/*
 * Plan usage as Claude Code and Codex report it. Both are asked through the user's own signed-in
 * CLI; Salp never reads its credentials or calls the providers' endpoints.
 */

/** The plan's limit stopped a turn. */
export class UsageLimitError extends Error {
  constructor(
    message: string,
    readonly resetsAt: number | null
  ) {
    super(message)
  }
}

const percent = (value: number) => Math.min(100, Math.max(0, value))
const epochSeconds = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : null
const timestamp = (value: unknown) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) ? time : null
}

/** Replace the windows an update names and keep the rest. */
export function mergeLimits(
  known: AgentLimits | undefined,
  windows: readonly AgentLimitWindow[],
  now = Date.now()
): AgentLimits {
  const updated = new Map(windows.map(window => [window.id, window]))
  return {
    checkedAt: now,
    windows: [
      ...(known?.windows ?? []).map(window => {
        const next = updated.get(window.id)
        updated.delete(window.id)
        return next ?? window
      }),
      ...updated.values()
    ]
  }
}

const CLAUDE_WINDOWS: Record<string, string> = { five_hour: 'Session', seven_day: 'Weekly' }

function claudeSpend(limits: Json): number | null {
  const extra = object(limits.extra_usage)
  if (extra.is_enabled !== true) return null
  const { used_credits: used, monthly_limit: limit, utilization } = extra
  if (typeof used === 'number' && typeof limit === 'number' && used >= 0 && limit > 0)
    return (used / limit) * 100
  return typeof utilization === 'number' ? utilization : null
}

/** The answer behind Claude Code's `/usage`; its percentages are 0 to 100. */
export function claudeLimits(response: unknown, now = Date.now()): AgentLimits {
  const usage = object(response)
  const limits = object(usage.rate_limits)
  const windows: AgentLimitWindow[] = []
  if (usage.rate_limits_available !== true) return { windows, checkedAt: now }
  for (const [id, label] of Object.entries(CLAUDE_WINDOWS)) {
    const window = object(limits[id])
    if (typeof window.utilization === 'number')
      windows.push({
        id,
        label,
        usedPercent: percent(window.utilization),
        resetsAt: timestamp(window.resets_at)
      })
  }
  for (const entry of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    const window = object(entry)
    const name = string(window.display_name)
    if (name && typeof window.utilization === 'number')
      windows.push({
        id: `model:${name}`,
        label: `${name} weekly`,
        usedPercent: percent(window.utilization),
        resetsAt: timestamp(window.resets_at)
      })
  }
  const spend = claudeSpend(limits)
  if (spend !== null)
    windows.push({
      id: 'spend',
      label: 'Monthly spend',
      usedPercent: percent(spend),
      resetsAt: null
    })
  return { windows, checkedAt: now }
}

/** A `rate_limit_event`; its utilization is 0 to 1. */
export function claudeLimitUpdate(info: Json): AgentLimitWindow | null {
  const id = string(info.rateLimitType)
  const label = CLAUDE_WINDOWS[id]
  if (!label || typeof info.utilization !== 'number') return null
  return {
    id,
    label,
    usedPercent: percent(info.utilization * 100),
    resetsAt: epochSeconds(info.resetsAt)
  }
}

/** Whether Claude refused to go on, and until when. Paid extra usage keeps the turn going. */
export function claudeBlockedUntil(info: Json): { resetsAt: number | null } | null {
  if (info.status !== 'rejected') return null
  if (info.isUsingOverage === true || info.overageInUse === true) return null
  return { resetsAt: epochSeconds(info.resetsAt) }
}

const WEEK = 7 * 24 * 60
const MONTH = 30 * 24 * 60

/** Updates during a turn are partial: what they leave out still holds. */
export function mergeCodexLimits(known: Json | null, update: Json): Json | null {
  // Limits of single models must not replace the plan's own.
  if (update.limitId && update.limitId !== 'codex') return known
  const given = Object.entries(update).filter(([, value]) => value !== undefined)
  return { ...known, ...Object.fromEntries(given) }
}

/** The snapshot from `account/rateLimits/read`, preferring the plan's own limit. */
export function codexSnapshot(response: Json): Json {
  const plan = object(object(response.rateLimitsByLimitId).codex)
  return Object.keys(plan).length ? plan : object(response.rateLimits)
}

export function codexWindows(snapshot: Json | null): AgentLimitWindow[] {
  if (!snapshot || (snapshot.limitId && snapshot.limitId !== 'codex')) return []
  const monthly = snapshot.planType === 'free' || snapshot.planType === 'go'
  const windows: AgentLimitWindow[] = []
  // Primary and secondary are positions; their duration says which allowance they are.
  for (const [id, fallback] of [
    ['primary', monthly ? MONTH : 0],
    ['secondary', WEEK]
  ] as const) {
    const window = object(snapshot[id])
    if (typeof window.usedPercent !== 'number') continue
    const minutes =
      typeof window.windowDurationMins === 'number' ? window.windowDurationMins : fallback
    windows.push({
      id,
      label: minutes >= MONTH ? 'Monthly' : minutes >= WEEK ? 'Weekly' : 'Session',
      usedPercent: percent(window.usedPercent),
      resetsAt: epochSeconds(window.resetsAt)
    })
  }
  const individual = object(snapshot.individualLimit)
  if (typeof individual.remainingPercent === 'number')
    windows.push({
      id: 'individual',
      label: 'Monthly credits',
      usedPercent: percent(100 - individual.remainingPercent),
      resetsAt: epochSeconds(individual.resetsAt)
    })
  return windows
}

/** Every used-up plan window has to start over before Codex continues, so the latest one counts. */
export function codexBlockedUntil(
  snapshot: Json | null,
  now = Date.now()
): { resetsAt: number | null } | null {
  const windows = codexWindows(snapshot)
  const plan = windows.filter(window => window.id !== 'individual')
  const spent = (plan.length ? plan : windows).filter(
    window => window.usedPercent >= 100 && (window.resetsAt === null || window.resetsAt > now)
  )
  if (!spent.length) return null
  return spent.some(window => window.resetsAt === null)
    ? { resetsAt: null }
    : { resetsAt: Math.max(...spent.map(window => window.resetsAt!)) }
}

const CODEX_RESET =
  /try again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([AP]M)/i
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Codex also writes the reset into its message, in local time: "try again at 3:37 PM." */
export function codexMessageReset(message: string, now = Date.now()): number | null {
  const match = CODEX_RESET.exec(message)
  if (!match) return null
  const [, month, day, year, hour, minute, half] = match
  const at = new Date(now)
  if (month) {
    if (!MONTHS.includes(month)) return null
    at.setFullYear(Number(year), MONTHS.indexOf(month), Number(day))
  }
  at.setHours((Number(hour) % 12) + (half!.toUpperCase() === 'PM' ? 12 : 0), Number(minute), 0, 0)
  // Codex drops the seconds, so the next minute is the first one after the reset.
  const reset = at.getTime() + 60_000
  return reset > now ? reset : null
}
