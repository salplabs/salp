// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import {
  STARTUP_MARKS,
  STARTUP_ORIGIN,
  ensureStartupOrigin,
  getStartupScoreboard,
  markStartup
} from './startupMarks'

afterEach(() => {
  performance.clearMarks()
  performance.clearMeasures()
  vi.restoreAllMocks()
})

it('exports stable mark names for budgets', () => {
  expect(STARTUP_ORIGIN).toBe('salp-startup:origin')
  expect(STARTUP_MARKS.entryEvaluated).toBe('salp-startup:entry-evaluated')
  expect(STARTUP_MARKS.contributionsInstalled).toBe('salp-startup:contributions-installed')
  expect(STARTUP_MARKS.workbenchMounted).toBe('salp-startup:workbench-mounted')
  expect(STARTUP_MARKS.catalogReady).toBe('salp-startup:catalog-ready')
})

it('records marks and origin measures once', () => {
  markStartup(STARTUP_MARKS.entryEvaluated)
  markStartup(STARTUP_MARKS.entryEvaluated)
  markStartup(STARTUP_MARKS.workbenchMounted)

  const marks = performance.getEntriesByType('mark').map(entry => entry.name)
  expect(marks).toEqual([
    STARTUP_ORIGIN,
    STARTUP_MARKS.entryEvaluated,
    STARTUP_MARKS.workbenchMounted
  ])

  const measures = performance.getEntriesByType('measure').map(entry => entry.name)
  expect(measures).toContain('salp-startup:to-entry-evaluated')
  expect(measures).toContain('salp-startup:to-workbench-mounted')
})

it('ensureStartupOrigin is idempotent', () => {
  ensureStartupOrigin()
  ensureStartupOrigin()
  expect(performance.getEntriesByName(STARTUP_ORIGIN, 'mark')).toHaveLength(1)
})

it('builds a scoreboard with missing phases listed', () => {
  markStartup(STARTUP_MARKS.entryEvaluated)
  markStartup(STARTUP_MARKS.workbenchMounted)

  const board = getStartupScoreboard()
  expect(board.fromOriginMs.entry).toBeGreaterThanOrEqual(0)
  expect(board.fromOriginMs.workbenchMounted).toBeGreaterThanOrEqual(0)
  expect(board.fromOriginMs.contributions).toBeNull()
  expect(board.fromOriginMs.catalogReady).toBeNull()
  // Every phase without a mark is listed, including the later startup phases.
  expect(board.missing).toEqual(expect.arrayContaining(['contributions', 'catalogReady']))
  expect(board.missing).not.toContain('workbenchMounted')
  expect(board.desktop).toBeNull()
})

it('attaches optional desktop phases to the scoreboard', () => {
  const board = getStartupScoreboard({
    desktop: { bedrock_warmup: 18.2, setup_return: 42 }
  })
  expect(board.desktop).toEqual({ bedrock_warmup: 18.2, setup_return: 42 })
})
