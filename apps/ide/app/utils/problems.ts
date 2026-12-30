import type { Diagnostic as LspDiagnostic } from 'vscode-languageserver-protocol'
import type { LintDiagnostic } from '@salpland/ide-runtime/protocol'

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

/** Worst severity per path (1 = error … 4 = hint) and how many problems it has. */
export type PathProblemSummary = { severity: number; count: number }

function messageText(diagnostic: ProblemDiagnostic) {
  const message = diagnostic.message as unknown
  if (typeof message === 'string') return message
  return String((message as { value?: unknown } | null)?.value ?? '')
}

/**
 * Problems grouped by file: files with errors first, then by path; items by
 * staleness, severity, then position. Stale findings never count as errors. `text` filters by message, source or path.
 */
export function groupProblems(
  problems: ReadonlyMap<string, readonly ProblemDiagnostic[]>,
  options: {
    otherPack?: boolean
    sources?: ReadonlySet<ProblemProvider>
    text?: string
    /** Severities to hide (1 error, 2 warning, 3 info, 4 hint — 3 and 4 toggle together). */
    hidden?: ReadonlySet<number>
  } = {}
): ProblemGroup[] {
  const query = options.text?.trim().toLowerCase() ?? ''
  const groups: ProblemGroup[] = []
  for (const [path, diagnostics] of problems) {
    const pathMatches = !query || path.toLowerCase().includes(query)
    const items: ProblemItem[] = []
    for (const diagnostic of diagnostics) {
      const provider = diagnostic.provider ?? 'language'
      if (options.sources && !options.sources.has(provider)) continue
      const severity = diagnostic.severity ?? 1
      if (options.hidden?.has(Math.min(severity, 3))) continue
      const message = messageText(diagnostic)
      const code = diagnostic.code == null ? '' : String(diagnostic.code)
      const source = [diagnostic.source, code].filter(Boolean).join(' · ') || undefined
      if (
        !pathMatches &&
        !`${message} ${diagnostic.context ?? ''} ${source ?? ''} ${provider} ${diagnostic.logLevel ?? ''} ${diagnostic.raw ?? ''}`
          .toLowerCase()
          .includes(query)
      )
        continue
      items.push({
        severity,
        message,
        summary: diagnostic.summary,
        source,
        line: diagnostic.range ? diagnostic.range.start.line + 1 : null,
        column: diagnostic.range ? diagnostic.range.start.character + 1 : null,
        provider,
        raw: diagnostic.raw,
        packFolder: diagnostic.packFolder,
        context: diagnostic.context,
        logLevel: diagnostic.logLevel,
        firstTimestamp: diagnostic.firstTimestamp,
        lastTimestamp: diagnostic.lastTimestamp,
        occurrences: diagnostic.occurrences ?? 1,
        stale: diagnostic.stale ?? false,
        ...(diagnostic.lint ? { lint: diagnostic.lint } : {})
      })
    }
    if (!items.length) continue
    items.sort(
      (left, right) =>
        Number(left.stale) - Number(right.stale) ||
        left.severity - right.severity ||
        (left.line ?? 0) - (right.line ?? 0) ||
        (left.column ?? 0) - (right.column ?? 0)
    )
    const slash = path.lastIndexOf('/')
    groups.push({
      otherPack: options.otherPack,
      path,
      name: !path ? 'Project / runtime' : slash < 0 ? path : path.slice(slash + 1),
      directory: slash < 0 ? '' : path.slice(0, slash),
      errors: items.filter(item => item.severity === 1 && !item.stale).length,
      warnings: items.filter(item => item.severity === 2 && !item.stale).length,
      items
    })
  }
  groups.sort(
    (left, right) =>
      Number(right.errors > 0) - Number(left.errors > 0) || left.path.localeCompare(right.path)
  )
  return groups
}

export type ProblemRow =
  | { kind: 'group'; key: string; group: ProblemGroup; collapsed: boolean }
  | { kind: 'item'; key: string; group: ProblemGroup; item: ProblemItem }

/** Flattens groups into one row per file header and per visible problem, for virtualized rendering. */
export function problemRows(
  groups: readonly ProblemGroup[],
  collapsed: ReadonlySet<string>
): ProblemRow[] {
  const rows: ProblemRow[] = []
  for (const group of groups) {
    const isCollapsed = collapsed.has(group.path)
    rows.push({ kind: 'group', key: `group:${group.path}`, group, collapsed: isCollapsed })
    if (isCollapsed) continue
    group.items.forEach((item, index) => {
      rows.push({ kind: 'item', key: `item:${group.path}:${index}`, group, item })
    })
  }
  return rows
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
