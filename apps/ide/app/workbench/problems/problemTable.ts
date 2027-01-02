import { grown, Strings } from '@salplabs/columns'
import type { Diagnostic } from 'vscode-languageserver-protocol'
import { pooledProblems, ProblemPool, type PooledProblems } from './problemPool'
import { PROBLEM_SOURCES } from './problems'
import type {
  ProblemProvider,
  PathProblemSummary,
  ProblemCounts,
  ProblemDiagnostic,
  ProblemPathSummary,
  ProjectProblems
} from './problems'

type Problems = readonly ProblemDiagnostic[]
/** All but the language server, whose problems come first. The others follow in this order. */
const REPORTS = PROBLEM_SOURCES.filter(source => source.id !== 'language')
type ProblemsByPath = ReadonlyMap<string, Problems>

const NONE = -1
const UNUSED_IGNORE_RULE = 'std/check/unused-ignore'
const EMPTY: ProblemsByPath = new Map()

/**
 * Lint findings without the unused ignores the language server reports too. Extension rules
 * judge ignores for missing extensions in every file they check, also ones it does not read.
 */
function withoutReportedIgnores(lint: Problems, language: readonly Diagnostic[]) {
  const reported = language.filter(item => item.code === UNUSED_IGNORE_RULE)
  if (!reported.length) return lint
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
  private readonly severities = [0, 0, 0, 0]
  private readonly sources = { language: 0, lint: 0, build: 0, minecraft: 0 }
  readonly counts: ProblemCounts = { severities: this.severities, sources: this.sources }

  private paths = new Strings()
  /** The revision in which each path got other problems. */
  private changed = new Uint32Array(64)
  /** The row of the folder around each path. */
  private parent = new Int32Array(64).fill(NONE)
  /** How many problems each file has itself. */
  private errors = new Uint32Array(64)
  private warnings = new Uint32Array(64)
  private infos = new Uint32Array(64)
  /** How many problems all files inside each folder have. */
  private errorsInside = new Uint32Array(64)
  private warningsInside = new Uint32Array(64)
  /** The language server reports by far the most, so what it has found is pooled. */
  private readonly language: (PooledProblems | undefined)[] = []
  private readonly pool = new ProblemPool()
  private readonly reports: Record<Exclude<ProblemProvider, 'language'>, (Problems | undefined)[]> =
    {
      lint: [],
      build: [],
      minecraft: []
    }
  private readonly replaced = new Map<ProblemProvider, ProblemsByPath>()

  /** Replaces what a source has found in one file. */
  set(source: ProblemProvider, path: string, problems: Problems | undefined): void {
    const next = problems?.length ? problems : undefined
    const known = this.paths.find(path)
    if (known === NONE && !next) return
    this.write(source, known === NONE ? this.rowOf(path) : known, next)
  }

  /** Replaces everything that a source has found. Files with the same list as before cost nothing. */
  replace(source: ProblemProvider, problems: ProblemsByPath): void {
    const before = this.replaced.get(source) ?? EMPTY
    if (before === problems) return
    this.replaced.set(source, problems)
    for (const path of before.keys()) if (!problems.has(path)) this.set(source, path, undefined)
    for (const [path, list] of problems) this.set(source, path, list)
    this.forgetPaths()
  }

  /** Removes everything that a source has found. */
  clear(source: ProblemProvider): void {
    for (let row = 0; row < this.paths.size; row++) this.write(source, row, undefined)
    this.replaced.delete(source)
    this.forgetPaths()
  }

  get(path: string): Problems | undefined {
    const row = this.paths.find(path)
    return row === NONE ? undefined : this.read(row)
  }

  has(path: string): boolean {
    const row = this.paths.find(path)
    return row !== NONE && this.isFile(row)
  }

  *keys(): Generator<string> {
    for (let row = 0; row < this.paths.size; row++) if (this.isFile(row)) yield this.paths.text(row)
  }

  *changedSince(revision: number): Generator<string> {
    for (let row = 0; row < this.paths.size; row++)
      if (this.changed[row]! > revision) yield this.paths.text(row)
  }

  /** What the language server has found in a file. */
  languageProblems(path: string): readonly Diagnostic[] | undefined {
    const row = this.paths.find(path)
    const problems = this.language[row]
    return problems && pooledProblems(problems)
  }

  *entries(): Generator<[string, Problems]> {
    for (let row = 0; row < this.paths.size; row++) {
      const problems = this.read(row)
      if (problems) yield [this.paths.text(row), problems]
    }
  }

  /** The worst severity in a file or folder and how many problems it has, for the explorer. */
  summary(path: string): PathProblemSummary | undefined {
    const row = path ? this.paths.find(path) : NONE
    if (row === NONE) return undefined
    const isFile = this.isFile(row)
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
      this.changed = grown(this.changed, row + 1)
      this.errors = grown(this.errors, row + 1)
      this.warnings = grown(this.warnings, row + 1)
      this.infos = grown(this.infos, row + 1)
      this.errorsInside = grown(this.errorsInside, row + 1)
      this.warningsInside = grown(this.warningsInside, row + 1)
    }
    const slash = path.lastIndexOf('/')
    // Nothing shows a badge for what is around the packs.
    if (slash > 0) {
      // Adding the folder can replace the lists.
      const folder = this.rowOf(path.slice(0, slash))
      this.parent[row] = folder
    }
    return row
  }

  private isFile(row: number): boolean {
    return !!this.language[row] || REPORTS.some(({ id }) => this.reports[id][row])
  }

  private read(row: number): Problems | undefined {
    const language = this.language[row]
    const lists = this.reportsOf(row)
    if (language) lists.unshift(pooledProblems(language))
    return lists.length > 1 ? lists.flat() : lists[0]
  }

  /** What all but the language server have found. */
  private reportsOf(row: number): Problems[] {
    const reports: Problems[] = []
    for (const { id } of REPORTS) {
      const list = this.reports[id][row]
      if (!list) continue
      const language = id === 'lint' && this.language[row]
      const shown = language ? withoutReportedIgnores(list, pooledProblems(language)) : list
      if (shown.length) reports.push(shown)
    }
    return reports
  }

  private write(source: ProblemProvider, row: number, next: Problems | undefined): void {
    const wasFile = this.isFile(row)
    const list = source === 'language' ? undefined : this.reports[source]
    const before = this.language[row]
    if (list ? list[row] === next : !before && !next) return
    this.count(row, -1)
    if (list) list[row] = next
    else {
      // The new ones go in first: most of them are usually what the file had before.
      this.language[row] = next && this.pool.add(next as readonly Diagnostic[])
      if (before) this.pool.remove(before)
    }
    this.count(row, 1)
    this.size += Number(this.isFile(row)) - Number(wasFile)
  }

  /** What each problem of a file says, without its place. */
  private foundIn(row: number): Pick<ProblemDiagnostic, 'severity' | 'stale' | 'provider'>[] {
    const language = this.language[row]?.findings.map(finding => finding.about) ?? []
    return [...language, ...this.reportsOf(row).flat()]
  }

  /** Adds the problems of a file to those of the project, or takes them away. */
  private count(row: number, by: 1 | -1): void {
    let errors = 0
    let warnings = 0
    let infos = 0
    for (const { severity = 1, provider = 'language', stale } of this.foundIn(row)) {
      this.severities[Math.min(severity, 3)]! += by
      this.sources[provider] += by
      if (by < 0 || stale) continue
      if (severity === 1) errors++
      else if (severity === 2) warnings++
      else infos++
    }
    if (by < 0) return
    this.changed[row] = ++this.revision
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
    this.language.length = 0
    for (const { id } of REPORTS) this.reports[id].length = 0
    this.changed.fill(0)
    this.parent.fill(NONE)
  }
}

/** What the table has now, as a new object that says that something has changed. */
export function problemsOf(table: ProblemTable): ProjectProblems {
  const values = function* () {
    for (const [, problems] of table.entries()) yield problems
  }
  const entries = () => table.entries() as MapIterator<[string, Problems]>
  const view: ProjectProblems = {
    counts: table.counts,
    revision: table.revision,
    changedSince: revision => table.changedSince(revision),
    get size() {
      return table.size
    },
    get: path => table.get(path),
    has: path => table.has(path),
    keys: () => table.keys() as MapIterator<string>,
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
