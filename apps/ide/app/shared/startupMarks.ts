/**
 * Browser IDE cold-start marks (measurement only).
 *
 * Use `performance.getEntriesByName` / `getEntriesByType('measure')` or
 * `window.__salpStartupScoreboard()` to read durations. Production stays quiet unless marks
 * are inspected; `console.debug` runs in development only.
 */

export const STARTUP_ORIGIN = 'salp-startup:origin'

export const STARTUP_MARKS = {
  /** The application entry module has evaluated; nothing but the backdrop is painted yet. */
  entryEvaluated: 'salp-startup:entry-evaluated',
  contributionsInstalled: 'salp-startup:contributions-installed',
  workbenchMounted: 'salp-startup:workbench-mounted',
  /** Desktop, only while the probe is on: a frame with the workbench has been drawn. */
  firstFrame: 'salp-startup:first-frame',
  /** Desktop, only while the probe is on: the page has the catalog and the saved project. */
  snapshotReceived: 'salp-startup:snapshot-received',
  desktopRuntimeLoaded: 'salp-startup:desktop-runtime-loaded',
  catalogReady: 'salp-startup:catalog-ready',
  projectActivated: 'salp-startup:project-activated',
  /** The workbench is on screen; restore continues inside it. */
  shellVisible: 'salp-startup:shell-visible',
  explorerReady: 'salp-startup:explorer-ready',
  tabsRestored: 'salp-startup:tabs-restored',
  lspReady: 'salp-startup:lsp-ready',
  diagnosticsSettled: 'salp-startup:diagnostics-settled'
} as const

export type StartupMarkName = (typeof STARTUP_MARKS)[keyof typeof STARTUP_MARKS]

const MEASURE_PREFIX = 'salp-startup:to-'

function canUsePerformance(): boolean {
  return (
    typeof performance !== 'undefined' &&
    typeof performance.mark === 'function' &&
    typeof performance.measure === 'function'
  )
}

function debugLog(message: string, detail?: unknown): void {
  if (!import.meta.dev) return
  if (detail === undefined) console.debug(message)
  else console.debug(message, detail)
}

/** Ensure the origin mark exists so later measures have a baseline. */
export function ensureStartupOrigin(): void {
  if (!canUsePerformance()) return
  if (performance.getEntriesByName(STARTUP_ORIGIN, 'mark').length > 0) return
  performance.mark(STARTUP_ORIGIN)
  debugLog(`[salp-startup] ${STARTUP_ORIGIN}`, performance.now())
}

/** Record a named startup mark and measure elapsed time from origin. */
export function markStartup(name: StartupMarkName | typeof STARTUP_ORIGIN): void {
  if (!canUsePerformance()) return
  ensureStartupOrigin()
  if (name !== STARTUP_ORIGIN && performance.getEntriesByName(name, 'mark').length > 0) {
    return
  }
  performance.mark(name)
  const atMs = performance.now()
  debugLog(`[salp-startup] ${name}`, atMs)
  if (name === STARTUP_ORIGIN) return
  const measureName = `${MEASURE_PREFIX}${name.slice('salp-startup:'.length)}`
  let fromOriginMs: number | null = null
  try {
    if (performance.getEntriesByName(measureName, 'measure').length === 0) {
      performance.measure(measureName, STARTUP_ORIGIN, name)
      const entry = performance.getEntriesByName(measureName, 'measure')[0]
      fromOriginMs = entry?.duration ?? null
      debugLog(`[salp-startup] ${measureName}`, entry?.duration)
    }
  } catch {
    // Browsers throw when the start mark is missing; origin was ensured above.
  }
  const reporter = (
    globalThis as {
      __salpReportStartupMark?: (mark: string, atMs: number, fromOriginMs: number | null) => void
    }
  ).__salpReportStartupMark
  if (reporter) {
    try {
      reporter(name.slice('salp-startup:'.length), atMs, fromOriginMs)
    } catch {
      // Telemetry must never disrupt application startup.
    }
  }
}

/** Friendly keys for the cold-start scoreboard. */
const STARTUP_SCOREBOARD_PHASES = {
  entry: STARTUP_MARKS.entryEvaluated,
  contributions: STARTUP_MARKS.contributionsInstalled,
  workbenchMounted: STARTUP_MARKS.workbenchMounted,
  catalogReady: STARTUP_MARKS.catalogReady,
  projectActivated: STARTUP_MARKS.projectActivated,
  shellVisible: STARTUP_MARKS.shellVisible,
  explorerReady: STARTUP_MARKS.explorerReady,
  tabsRestored: STARTUP_MARKS.tabsRestored,
  lspReady: STARTUP_MARKS.lspReady,
  diagnosticsSettled: STARTUP_MARKS.diagnosticsSettled
} as const

type StartupScoreboardPhase = keyof typeof STARTUP_SCOREBOARD_PHASES

type StartupScoreboardPhaseTiming = {
  mark: string
  atMs: number | null
  fromOriginMs: number | null
}

type StartupScoreboard = {
  scope: string
  measuredAt: string
  originAtMs: number | null
  phases: Record<StartupScoreboardPhase, StartupScoreboardPhaseTiming>
  /** Durations from origin for each phase (null when the mark is missing). */
  fromOriginMs: Record<StartupScoreboardPhase, number | null>
  missing: StartupScoreboardPhase[]
  desktop: Record<string, number> | null
}

function durationFromOrigin(markName: string): number | null {
  const measureName = `${MEASURE_PREFIX}${markName.slice('salp-startup:'.length)}`
  const measure = performance.getEntriesByName(measureName, 'measure')[0]
  if (measure) return measure.duration
  const mark = performance.getEntriesByName(markName, 'mark')[0]
  const origin = performance.getEntriesByName(STARTUP_ORIGIN, 'mark')[0]
  if (mark && origin) return mark.startTime - origin.startTime
  return mark?.startTime ?? null
}

/**
 * Compact cold-start scoreboard exposed as `window.__salpStartupScoreboard()`.
 * Safe to call before every mark lands — missing phases are listed in `missing`.
 */
export function getStartupScoreboard(
  options: { desktop?: Record<string, number> | null } = {}
): StartupScoreboard {
  const origin = canUsePerformance()
    ? performance.getEntriesByName(STARTUP_ORIGIN, 'mark')[0]
    : undefined
  const phases = {} as StartupScoreboard['phases']
  const fromOriginMs = {} as StartupScoreboard['fromOriginMs']
  const missing: StartupScoreboardPhase[] = []

  for (const [key, markName] of Object.entries(STARTUP_SCOREBOARD_PHASES) as Array<
    [StartupScoreboardPhase, string]
  >) {
    const mark = canUsePerformance() ? performance.getEntriesByName(markName, 'mark')[0] : undefined
    const elapsed = canUsePerformance() ? durationFromOrigin(markName) : null
    phases[key] = {
      mark: markName,
      atMs: mark?.startTime ?? null,
      fromOriginMs: elapsed
    }
    fromOriginMs[key] = elapsed
    if (elapsed === null) missing.push(key)
  }

  return {
    scope: 'Browser IDE cold-start scoreboard from salp-startup performance marks',
    measuredAt: new Date().toISOString(),
    originAtMs: origin?.startTime ?? null,
    phases,
    fromOriginMs,
    missing,
    desktop: options.desktop ?? null
  }
}
