import type { TreeRows } from '@salplabs/ui'
import type { Diagnostic as LspDiagnostic } from 'vscode-languageserver-protocol'
import type { LintDiagnostic } from '@salplabs/ide-runtime/protocol'

export type ProblemProvider = 'language' | 'lint' | 'build' | 'minecraft'
export const PROBLEM_SOURCES = [
  { id: 'language', label: 'Language' },
  { id: 'lint', label: 'Check' },
  { id: 'build', label: 'Build' },
  { id: 'minecraft', label: 'Minecraft' }
] as const
export type ProblemDiagnostic = Omit<LspDiagnostic, 'range'> & {
  range?: LspDiagnostic['range']
  /** Absent for the language server's own diagnostics. */
  provider?: ProblemProvider
  packFolder?: string
  raw?: string
  summary?: string
  context?: string
  logLevel?: string
  firstTimestamp?: string
  lastTimestamp?: string
  occurrences?: number
  /** The lint finding behind a `lint` problem, for its fixes. */
  lint?: LintDiagnostic
  /** Not reported again by Minecraft since the last successful build. */
  stale?: boolean
}

export type ProblemItem = {
  severity: number
  message: string
  summary?: string
  source?: string
  /** 1-based, for display and `revealPath`. */
  line: number | null
  column: number | null
  provider: ProblemProvider
  packFolder?: string
  raw?: string
  context?: string
  logLevel?: string
  firstTimestamp?: string
  lastTimestamp?: string
  occurrences: number
  stale: boolean
  lint?: LintDiagnostic
}

type ProblemGroup = {
  otherPack?: boolean
  path: string
  name: string
  directory: string
  errors: number
  warnings: number
  items: ProblemItem[]
}

/** How many problems a project has, with those from earlier loads. */
export type ProblemCounts = {
  /** By severity from 1. Hints count as infos. */
  readonly severities: readonly number[]
  readonly sources: Readonly<Record<ProblemProvider, number>>
}

/** The problems of a project by file. */
export type ProjectProblems = ReadonlyMap<string, readonly ProblemDiagnostic[]> & {
  readonly counts: ProblemCounts
  readonly revision: number
  /** The files that got other problems after a revision, or lost them. */
  changedSince(revision: number): Iterable<string>
}

/** Worst severity per path (1 = error … 4 = hint) and how many problems it has. */
export type PathProblemSummary = { severity: number; count: number }

function messageText(diagnostic: ProblemDiagnostic) {
  const message = diagnostic.message as unknown
  if (typeof message === 'string') return message
  return String((message as { value?: unknown } | null)?.value ?? '')
}

/** What the user wants to see of the problems. */
export type ProblemFilter = {
  otherPack?: boolean
  sources?: ReadonlySet<ProblemProvider>
  /** Part of a message, source or path. */
  text?: string
  /** Severities to hide (1 error, 2 warning, 3 info, 4 hint — 3 and 4 toggle together). */
  hidden?: ReadonlySet<number>
}

function matches(item: ProblemItem, { sources, hidden }: ProblemFilter, query: string) {
  if (sources && !sources.has(item.provider)) return false
  if (hidden?.has(Math.min(item.severity, 3))) return false
  if (!query) return true
  const { message, context = '', source = '', provider, logLevel = '', raw = '' } = item
  return `${message} ${context} ${source} ${provider} ${logLevel} ${raw}`
    .toLowerCase()
    .includes(query)
}

function problemItem(diagnostic: ProblemDiagnostic): ProblemItem {
  const code = diagnostic.code == null ? '' : String(diagnostic.code)
  const start = diagnostic.range?.start
  return {
    severity: diagnostic.severity ?? 1,
    message: messageText(diagnostic),
    summary: diagnostic.summary,
    source: [diagnostic.source, code].filter(Boolean).join(' · ') || undefined,
    line: start ? start.line + 1 : null,
    column: start ? start.character + 1 : null,
    provider: diagnostic.provider ?? 'language',
    raw: diagnostic.raw,
    packFolder: diagnostic.packFolder,
    context: diagnostic.context,
    logLevel: diagnostic.logLevel,
    firstTimestamp: diagnostic.firstTimestamp,
    lastTimestamp: diagnostic.lastTimestamp,
    occurrences: diagnostic.occurrences ?? 1,
    stale: diagnostic.stale ?? false,
    ...(diagnostic.lint ? { lint: diagnostic.lint } : {})
  }
}

/** The problems of one file by staleness, severity, then position. None if the filter hides all. */
function problemGroup(
  path: string,
  diagnostics: readonly ProblemDiagnostic[],
  filter: ProblemFilter
): ProblemGroup[] {
  const text = filter.text?.trim().toLowerCase() ?? ''
  const query = path.toLowerCase().includes(text) ? '' : text
  const items = diagnostics.map(problemItem).filter(item => matches(item, filter, query))
  if (!items.length) return []
  items.sort(
    (left, right) =>
      Number(left.stale) - Number(right.stale) ||
      left.severity - right.severity ||
      (left.line ?? 0) - (right.line ?? 0) ||
      (left.column ?? 0) - (right.column ?? 0)
  )
  const slash = path.lastIndexOf('/')
  return [
    {
      otherPack: filter.otherPack,
      path,
      name: !path ? 'Project / runtime' : slash < 0 ? path : path.slice(slash + 1),
      directory: slash < 0 ? '' : path.slice(0, slash),
      errors: items.filter(item => item.severity === 1 && !item.stale).length,
      warnings: items.filter(item => item.severity === 2 && !item.stale).length,
      items
    }
  ]
}

/** Files with errors first, then by path. Stale findings never count as errors. */
const byErrorsAndPath = (left: ProblemGroup, right: ProblemGroup) =>
  Number(right.errors > 0) - Number(left.errors > 0) || left.path.localeCompare(right.path)

/** Problems grouped by file. */
export function groupProblems(
  problems: ReadonlyMap<string, readonly ProblemDiagnostic[]>,
  filter: ProblemFilter = {}
): ProblemGroup[] {
  return [...problems]
    .flatMap(([path, diagnostics]) => problemGroup(path, diagnostics, filter))
    .sort(byErrorsAndPath)
}

/** The groups of a project, and what they were made from. */
export type ProblemList = {
  readonly groups: readonly ProblemGroup[]
  readonly filter: ProblemFilter
  readonly revision: number
}

/** Follows the problems of a project. Only files with other problems get a new group. */
export function listProblems(
  problems: ProjectProblems,
  filter: ProblemFilter,
  before?: ProblemList
): ProblemList {
  const { revision } = problems
  if (before?.filter !== filter)
    return { groups: groupProblems(problems, filter), filter, revision }
  const changed = new Set(problems.changedSince(before.revision))
  const groups = before.groups.filter(({ path }) => !changed.has(path) && problems.has(path))
  for (const path of changed) groups.push(...problemGroup(path, problems.get(path) ?? [], filter))
  return { groups: groups.sort(byErrorsAndPath), filter, revision }
}

export type ProblemRow =
  | { kind: 'group'; key: string; group: ProblemGroup; collapsed: boolean }
  | { kind: 'item'; key: string; group: ProblemGroup; item: ProblemItem }

/**
 * A row for each file and for each of its visible problems. They are worked out from the groups
 * when the list shows them, because there can be tens of thousands.
 */
export function problemRows(
  groups: readonly ProblemGroup[],
  collapsed: ReadonlySet<string>
): TreeRows<ProblemRow> {
  /** The row of each file, and behind them the number of all rows. */
  const starts = new Int32Array(groups.length + 1)
  const numbers = new Map<string, number>()
  groups.forEach(({ path, items }, number) => {
    numbers.set(path, number)
    starts[number + 1] = starts[number]! + 1 + (collapsed.has(path) ? 0 : items.length)
  })
  const length = starts[groups.length]!
  /** The last file that starts at a row or above it. */
  const numberAt = (row: number) => {
    let low = 0
    let high = groups.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (starts[middle]! <= row) low = middle
      else high = middle - 1
    }
    return low
  }
  return {
    length,
    at(row) {
      if (row < 0 || row >= length) return undefined
      const number = numberAt(row)
      const group = groups[number]!
      const index = row - starts[number]! - 1
      return index < 0
        ? { kind: 'group', key: `group:${group.path}`, group, collapsed: collapsed.has(group.path) }
        : { kind: 'item', key: `item:${group.path}:${index}`, group, item: group.items[index]! }
    },
    rowOf(key) {
      const isGroup = key.startsWith('group:')
      const end = isGroup ? key.length : key.lastIndexOf(':')
      const number = numbers.get(key.slice(key.indexOf(':') + 1, end))
      if (number === undefined) return -1
      const row = starts[number]! + (isGroup ? 0 : Number(key.slice(end + 1)) + 1)
      return row < starts[number + 1]! ? row : -1
    },
    placeOf(row) {
      const number = numberAt(row)
      const start = starts[number]!
      return row === start
        ? { level: 1, parent: -1, position: number + 1, siblings: groups.length }
        : { level: 2, parent: start, position: row - start, siblings: groups[number]!.items.length }
    }
  }
}

/** Explorer badges: files have their own problems, folders those of everything inside. */
export type ProblemPathSummary = {
  get(path: string): PathProblemSummary | undefined
}

export function problemSeverityIcon(severity: number): { icon: string; class: string } {
  if (severity === 1) return { icon: 'i-lucide-circle-x', class: 'text-error' }
  if (severity === 2) return { icon: 'i-lucide-triangle-alert', class: 'text-warning' }
  return { icon: 'i-lucide-info', class: 'text-info' }
}

/** Human-readable hover/copy details; machine paths remain in the raw-copy action. */
export function problemDetails(item: ProblemItem): string {
  const times =
    item.firstTimestamp === item.lastTimestamp
      ? item.firstTimestamp
      : [item.firstTimestamp, item.lastTimestamp].filter(Boolean).join(' – ')
  return [
    item.message,
    item.context,
    item.packFolder,
    item.source,
    item.stale ? 'From an earlier load. This problem may already be fixed.' : undefined,
    item.logLevel ? `Log level: ${item.logLevel}` : undefined,
    times ? `Time: ${times}` : undefined,
    item.occurrences > 1 ? `Occurrences: ${item.occurrences}` : undefined
  ]
    .filter(Boolean)
    .join('\n')
}
