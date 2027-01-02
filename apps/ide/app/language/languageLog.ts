import { Cell } from '~/shared/cell'

export type LanguageServiceLogLevel = 'info' | 'warning' | 'error'

/** Frozen when logged, so every snapshot can share it. */
export type LanguageServiceLogEntry = {
  readonly id: number
  readonly time: number
  readonly level: LanguageServiceLogLevel
  readonly message: string
}

const LOG_LIMIT = 500

/** Lifecycle events and server log messages for the current IDE session. */
export function createLanguageLog() {
  const entries = new Cell<readonly LanguageServiceLogEntry[]>([])
  let nextId = 0

  function add(level: LanguageServiceLogLevel, message: string) {
    const entry = Object.freeze({ id: ++nextId, time: Date.now(), level, message })
    const latest = entries.now
    const next = latest.length >= LOG_LIMIT ? latest.slice(1 - LOG_LIMIT) : latest.slice()
    next.push(entry)
    entries.set(next)
  }

  function clear() {
    entries.set([])
  }

  /** The last `count` messages, as lines for a report. */
  const lines = (count: number) =>
    entries.now
      .slice(-count)
      .map(({ time, level, message }) => `${new Date(time).toISOString()} [${level}] ${message}`)

  return { entries: () => entries.value, add, clear, lines }
}

export type LanguageLog = ReturnType<typeof createLanguageLog>
