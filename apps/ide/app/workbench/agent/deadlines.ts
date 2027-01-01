import type { AgentThread } from './threads'

/** Clocks differ a little, and a limit that was not reset yet would stop the turn again. */
export const RESUME_MARGIN_MS = 30_000
/** A thread that should have gone on this long ago waits for the user instead. */
const RESUME_LATE_MS = 24 * 60 * 60_000
/** The longest delay `setTimeout` takes. */
const TIMER_LIMIT_MS = 2 ** 31 - 1

export function expireDeadlines(thread: AgentThread, now: number): AgentThread {
  const late = now - RESUME_LATE_MS
  if (thread.resumeAt && thread.resumeAt < late)
    return { ...thread, resumeAt: undefined, wokenAt: now }
  if (thread.waits?.at && thread.waits.at < late)
    return { ...thread, waits: { ...thread.waits, at: null } }
  return thread
}

/** One timer for the next snooze, resume or start of the threads it was told about last. */
export function createDeadlines(passed: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return (threads: readonly AgentThread[]) => {
    clearTimeout(timer)
    const now = Date.now()
    const next = Math.min(
      ...threads.flatMap(({ snooze, resumeAt, waits }) =>
        // Once its time has come, a thread only waits for others.
        [snooze?.until, resumeAt, (waits?.at ?? 0) > now && waits!.at].filter(
          at => typeof at === 'number'
        )
      )
    )
    if (Number.isFinite(next))
      timer = setTimeout(passed, Math.min(Math.max(0, next - now), TIMER_LIMIT_MS))
  }
}
