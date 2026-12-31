import { grown, Strings } from '@salpland/columns'
import type { Diagnostic } from 'vscode-languageserver-protocol'
import type { PathProblemSummary, ProblemDiagnostic, ProblemPathSummary } from './problems'

type Problems = readonly ProblemDiagnostic[]
/** Whose problems come first in a file. */
const SOURCES = ['language', 'lint', 'build', 'minecraft'] as const
export type ProblemSource = (typeof SOURCES)[number]
export type ProblemsByPath = ReadonlyMap<string, Problems>

const NONE = -1
const UNUSED_IGNORE_RULE = 'std/check/unused-ignore'
const EMPTY: ProblemsByPath = new Map()

/**
 * Lint findings without the unused ignores the language server reports too. Extension rules
 * judge ignores for missing extensions in every file they check, also ones it does not read.
 */
function withoutReportedIgnores(lint: Problems, language: readonly Diagnostic[] | undefined) {
  const reported = language?.filter(item => item.code === UNUSED_IGNORE_RULE)
  if (!reported?.length) return lint
  return lint.filter(
    ({ code, range }) =>
      code !== UNUSED_IGNORE_RULE ||
      !reported.some(
        item =>
          item.range.start.line === range?.start.line &&
          item.range.start.character === range.start.character
      )
  )
}

/**
 * Lets the problems of one file share the texts that they have in common. Parsing makes a new
 * string for each, and a rule, its help and often the message are the same again and again.
 */
export function shareTexts<T extends object>(problems: readonly T[]): readonly T[] {
  if (problems.length < 2) return problems
  const texts = new Map<string, string>()
  const share = (holder: Record<string, unknown>) => {
    for (const key in holder) {
      const value = holder[key]
      if (typeof value === 'string') {
        const known = texts.get(value)
        if (known === undefined) texts.set(value, value)
        else holder[key] = known
      } else if (typeof value === 'object' && value) share(value as Record<string, unknown>)
    }
  }
  for (const problem of problems) share(problem as Record<string, unknown>)
  return problems
}

/**
 * The problems of a project, with one row for every file that has some and every folder around
 * them. A change only touches the row of its file and those above it. Each source has a list of
 * its own for a file, so none can clear those of another.
 */
export class ProblemTable {
  /** Goes up whenever a file has other problems. */
  revision = 0
  /** Goes up whenever a file has more or fewer of them. Nearly every key only moves some. */
  tallyRevision = 0
  /** How many files have problems. */
  size = 0
  readonly totals = { errors: 0, warnings: 0, infos: 0 }

  private paths = new Strings()
  /** The row of the folder around each path. */
  private parent = new Int32Array(64).fill(NONE)
  /** Of the file itself. */
  private errors = new Uint32Array(64)
  private warnings = new Uint32Array(64)
  private infos = new Uint32Array(64)
  /** Of everything in a folder. */
  private errorsInside = new Uint32Array(64)
  private warningsInside = new Uint32Array(64)
  private readonly lists: (Problems | undefined)[][] = SOURCES.map(() => [])
  /** The lists of all sources in one. Files with one source have the list of that. */
  private merged: (Problems | undefined)[] = []
  private readonly replaced = new Map<ProblemSource, ProblemsByPath>()

  /** Replaces what a source has found in one file. */
  set(source: ProblemSource, path: string, problems: Problems | undefined): void {
    const list = this.lists[SOURCES.indexOf(source)]!
    const known = this.paths.find(path)
    const next = problems?.length ? problems : undefined
    if ((known === NONE ? undefined : list[known]) === next) return
    const row = known === NONE ? this.rowOf(path) : known
    list[row] = next
    this.update(row)
  }

  /** Replaces everything that a source has found. Files with the same list as before cost nothing. */
  replace(source: ProblemSource, problems: ProblemsByPath): void {
    const before = this.replaced.get(source) ?? EMPTY
    if (before === problems) return
    this.replaced.set(source, problems)
    for (const path of before.keys()) if (!problems.has(path)) this.set(source, path, undefined)
    for (const [path, list] of problems) this.set(source, path, list)
    this.forgetPaths()
  }

  /** Removes everything that a source has found. */
  clear(source: ProblemSource): void {
    const list = this.lists[SOURCES.indexOf(source)]!
    for (let row = 0; row < list.length; row++)
      if (list[row]) {
        list[row] = undefined
        this.update(row)
      }
    this.replaced.delete(source)
    this.forgetPaths()
  }

  get(path: string): Problems | undefined {
    const row = this.paths.find(path)
    return row === NONE ? undefined : this.merged[row]
  }

  /** What the language server has found in a file. */
  languageProblems(path: string): readonly Diagnostic[] | undefined {
    const row = this.paths.find(path)
    return row === NONE ? undefined : (this.lists[0]![row] as readonly Diagnostic[] | undefined)
  }

  *entries(): Generator<[string, Problems]> {
    const { merged, paths } = this
    for (let row = 0; row < merged.length; row++)
      if (merged[row]) yield [paths.text(row), merged[row]!]
  }

  /** The worst severity in a file or folder and how many problems it has, for the explorer. */
  summary(path: string): PathProblemSummary | undefined {
    const row = path ? this.paths.find(path) : NONE
    if (row === NONE) return undefined
    const isFile = !!this.merged[row]
    const errors = (isFile ? this.errors : this.errorsInside)[row]!
    const count = errors + (isFile ? this.warnings : this.warningsInside)[row]!
    return count ? { severity: errors ? 1 : 2, count } : undefined
  }

  private rowOf(path: string): number {
    const { paths } = this
    let row = paths.find(path)
    if (row !== NONE) return row
    row = paths.id(path)
    if (row >= this.parent.length) {
      this.parent = grown(this.parent, row + 1, NONE)
      this.errors = grown(this.errors, row + 1)
      this.warnings = grown(this.warnings, row + 1)
      this.infos = grown(this.infos, row + 1)
      this.errorsInside = grown(this.errorsInside, row + 1)
      this.warningsInside = grown(this.warningsInside, row + 1)
    }
    const slash = path.lastIndexOf('/')
    // Nothing shows a badge for what is around the packs.
    if (slash > 0) this.parent[row] = this.rowOf(path.slice(0, slash))
    return row
  }

  private update(row: number): void {
    const [language, lint, build, minecraft] = this.lists.map(list => list[row])
    const shownLint = lint && withoutReportedIgnores(lint, language as readonly Diagnostic[])
    const lists = [language, shownLint, build, minecraft].filter(list => list?.length) as Problems[]
    const next = lists.length > 1 ? lists.flat() : lists[0]
    this.size += Number(!!next) - Number(!!this.merged[row])
    while (this.merged.length <= row) this.merged.push(undefined)
    this.merged[row] = next
    this.revision++
    let errors = 0
    let warnings = 0
    let infos = 0
    for (const { stale, severity = 1 } of next ?? [])
      if (stale) continue
      else if (severity === 1) errors++
      else if (severity === 2) warnings++
      else infos++
    const moreErrors = errors - this.errors[row]!
    const moreWarnings = warnings - this.warnings[row]!
    const moreInfos = infos - this.infos[row]!
    if (!moreErrors && !moreWarnings && !moreInfos) return
    this.tallyRevision++
    this.errors[row] = errors
    this.warnings[row] = warnings
    this.infos[row] = infos
    this.totals.errors += moreErrors
    this.totals.warnings += moreWarnings
    this.totals.infos += moreInfos
    if (!moreErrors && !moreWarnings) return
    for (let at = this.parent[row]!; at !== NONE; at = this.parent[at]!) {
      this.errorsInside[at]! += moreErrors
      this.warningsInside[at]! += moreWarnings
    }
  }

  /** Paths only go away together, because folders are around others. */
  private forgetPaths(): void {
    if (this.size || this.paths.size === 1) return
    this.paths = new Strings()
    this.merged = []
    for (const list of this.lists) list.length = 0
    this.parent.fill(NONE)
  }
}

/** What the table has now, as a new object that says that something has changed. */
export function problemsOf(table: ProblemTable): ProblemsByPath {
  const keys = function* () {
    for (const [path] of table.entries()) yield path
  }
  const values = function* () {
    for (const [, problems] of table.entries()) yield problems
  }
  const entries = () => table.entries() as MapIterator<[string, Problems]>
  const view: ProblemsByPath = {
    get size() {
      return table.size
    },
    get: path => table.get(path),
    has: path => !!table.get(path),
    keys: keys as () => MapIterator<string>,
    values: values as () => MapIterator<Problems>,
    entries,
    [Symbol.iterator]: entries,
    forEach(callback) {
      for (const [path, problems] of table.entries()) callback(problems, path, view)
    }
  }
  return view
}

/** The badges of the explorer, as a new object that says that some of them have changed. */
export function problemSummary(table: ProblemTable): ProblemPathSummary {
  return { get: path => table.summary(path) }
}
