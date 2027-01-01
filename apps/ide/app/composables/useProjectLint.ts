import type { WorkspacePlanProgress } from '@salplabs/ide-core/workspace'
import { taskProgress, updateWorkspaceTask } from '~/shared/taskProgress'
import { Accessor, createEffect, createMemo, createSignal, onCleanup } from '@solidjs/signals'

import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type {
  LintCategory,
  LintDiagnostic,
  LintFix,
  LintOverlay,
  LintReport,
  LintSeverity,
  SourceReplacement
} from '@salplabs/ide-runtime/protocol'
import { lineStartsOf } from '~/utils/lineStarts'
import type { ProblemDiagnostic } from '~/utils/problems'

/**
 * Language findings already arrive live from the language server (same rule
 * ids, same `salp.check.rules`); the IDE lints the remaining families.
 */
const IDE_LINT_CATEGORIES: LintCategory[] = ['project', 'plugin']

const SEVERITY: Record<LintSeverity, 1 | 2 | 3 | 4> = { error: 1, warning: 2, info: 3, hint: 4 }

/** Lint findings for the Problems panel, keyed by project-relative path ('' = project). */
export function lintProblems(report: LintReport | null): Map<string, ProblemDiagnostic[]> {
  const result = new Map<string, ProblemDiagnostic[]>()
  for (const diagnostic of report?.diagnostics ?? []) {
    const path = diagnostic.path ?? ''
    const problem: ProblemDiagnostic = {
      provider: 'lint',
      source: 'Check',
      code: diagnostic.rule,
      message: diagnostic.help ? `${diagnostic.message}\n${diagnostic.help}` : diagnostic.message,
      summary: diagnostic.message,
      severity: SEVERITY[diagnostic.severity],
      lint: diagnostic,
      ...(diagnostic.range
        ? {
            range: {
              start: {
                line: diagnostic.range.start.line,
                character: diagnostic.range.start.character
              },
              end: { line: diagnostic.range.end.line, character: diagnostic.range.end.character }
            }
          }
        : {})
    }
    result.set(path, [...(result.get(path) ?? []), problem])
  }
  return result
}

/** The finding in `diagnostics` that corresponds to `target` from an earlier run. */
export function matchingDiagnostic(
  diagnostics: readonly LintDiagnostic[],
  target: LintDiagnostic
): LintDiagnostic | undefined {
  const candidates = diagnostics.filter(
    item =>
      item.rule === target.rule && item.path === target.path && item.message === target.message
  )
  // Edits may have moved it: prefer the occurrence nearest its old line.
  const line = target.range?.start.line ?? 0
  const distance = (item: LintDiagnostic) => Math.abs((item.range?.start.line ?? 0) - line)
  return candidates.reduce<LintDiagnostic | undefined>(
    (best, item) => (!best || distance(item) < distance(best) ? item : best),
    undefined
  )
}

/**
 * Some fixes create a file (e.g. `.gitignore`). Create the missing targets
 * empty, so their edits stage like any other document change.
 */
export async function createMissingFixTargets(
  paths: readonly string[],
  ports: { exists: (path: string) => Promise<boolean>; create: (path: string) => Promise<void> }
): Promise<string[]> {
  // Existence checks are reads and run together; creation stays ordered so a failure stops later writes.
  const present = await Promise.all(paths.map(path => ports.exists(path)))
  const missing = [...new Set(paths.filter((_, index) => !present[index]))]
  for (const path of missing) await ports.create(path)
  return missing
}

/** JS string index of an LSP-style position (UTF-16 columns). */
function indexFromLineStarts(
  lineStarts: readonly number[],
  sourceLength: number,
  position: { line: number; character: number }
): number {
  const line = Math.max(0, position.line)
  if (line >= lineStarts.length) return sourceLength
  const lineEnd = line + 1 < lineStarts.length ? lineStarts[line + 1]! - 1 : sourceLength
  return Math.min(lineStarts[line]! + position.character, lineEnd)
}

type FileSpans = { starts: number[]; ends: number[] }

function lowerBound(values: readonly number[], target: number): number {
  let low = 0
  let high = values.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (values[mid]! < target) low = mid + 1
    else high = mid
  }
  return low
}

function hasSpanConflict(spans: FileSpans, start: number, end: number): boolean {
  const index = lowerBound(spans.starts, start)
  if (index > 0) {
    const from = spans.starts[index - 1]!
    const to = spans.ends[index - 1]!
    if ((start < to && from < end) || start === from) return true
  }
  if (index < spans.starts.length) {
    const from = spans.starts[index]!
    const to = spans.ends[index]!
    if ((start < to && from < end) || start === from) return true
  }
  return false
}

/** Insert a span, merging overlapping or same-start spans so neighbours decide conflicts. */
function insertSpan(spans: FileSpans, start: number, end: number): void {
  const { starts, ends } = spans
  let index = lowerBound(starts, start)
  let mergedStart = start
  let mergedEnd = end
  if (index > 0 && start < ends[index - 1]!) {
    index -= 1
    mergedStart = starts[index]!
    mergedEnd = Math.max(ends[index]!, mergedEnd)
  }
  let removeCount = 0
  while (
    index + removeCount < starts.length &&
    (starts[index + removeCount]! === mergedStart || starts[index + removeCount]! < mergedEnd)
  ) {
    mergedEnd = Math.max(mergedEnd, ends[index + removeCount]!)
    removeCount += 1
  }
  if (removeCount === 1) {
    starts[index] = mergedStart
    ends[index] = mergedEnd
  } else {
    starts.splice(index, removeCount, mergedStart)
    ends.splice(index, removeCount, mergedEnd)
  }
}

/** The first safe fix of each diagnostic, without overlapping edits. */
export function safeFixes(diagnostics: readonly LintDiagnostic[]): LintFix[] {
  const taken = new Map<string, FileSpans>()
  const fixes: LintFix[] = []
  for (const diagnostic of diagnostics) {
    const fix = diagnostic.fixes?.find(candidate => candidate.safe)
    if (!fix?.edits.length) continue
    let conflicts = false
    for (let index = 0; index < fix.edits.length; index++) {
      const edit = fix.edits[index]!
      const existing = taken.get(edit.path)
      if (existing && hasSpanConflict(existing, edit.range.start.offset, edit.range.end.offset)) {
        conflicts = true
        break
      }
    }
    if (conflicts) continue
    for (let index = 0; index < fix.edits.length; index++) {
      const edit = fix.edits[index]!
      let existing = taken.get(edit.path)
      if (!existing) {
        existing = { starts: [], ends: [] }
        taken.set(edit.path, existing)
      }
      insertSpan(existing, edit.range.start.offset, edit.range.end.offset)
    }
    fixes.push(fix)
  }
  return fixes
}

/** Apply `fixes` to the sources they touch in a single forward pass. */
export function planFixes(
  fixes: readonly LintFix[],
  documents: ReadonlyArray<{ path: string; source: string }>
): SourceReplacement[] {
  const byPath = new Map<string, Array<LintFix['edits'][number]>>()
  for (const fix of fixes) {
    for (const edit of fix.edits) {
      let bucket = byPath.get(edit.path)
      if (!bucket) {
        bucket = []
        byPath.set(edit.path, bucket)
      }
      bucket.push(edit)
    }
  }
  const plan: SourceReplacement[] = []
  for (const { path, source } of documents) {
    const edits = byPath.get(path)
    if (!edits?.length) continue
    const lineStarts = lineStartsOf(source)
    const ordered = new Array<{ start: number; end: number; text: string }>(edits.length)
    for (let index = 0; index < edits.length; index++) {
      const edit = edits[index]!
      ordered[index] = {
        start: indexFromLineStarts(lineStarts, source.length, edit.range.start),
        end: indexFromLineStarts(lineStarts, source.length, edit.range.end),
        text: edit.newText
      }
    }
    ordered.sort((left, right) => left.start - right.start || left.end - right.end)
    let overlapping = false
    let cursor = 0
    for (let index = 0; index < ordered.length; index++) {
      const edit = ordered[index]!
      if (edit.start < cursor || edit.end < edit.start) {
        overlapping = true
        break
      }
      cursor = edit.end
    }
    let after: string
    if (overlapping) {
      after = source
      ordered.sort((left, right) => right.start - left.start || right.end - left.end)
      for (let index = 0; index < ordered.length; index++) {
        const edit = ordered[index]!
        after = after.slice(0, edit.start) + edit.text + after.slice(edit.end)
      }
    } else {
      const chunks: string[] = []
      cursor = 0
      for (let index = 0; index < ordered.length; index++) {
        const edit = ordered[index]!
        if (edit.start > cursor) chunks.push(source.slice(cursor, edit.start))
        if (edit.text) chunks.push(edit.text)
        cursor = edit.end
      }
      if (cursor < source.length) chunks.push(source.slice(cursor))
      after = chunks.join('')
    }
    if (after !== source) plan.push({ path, before: source, after, replacements: ordered.length })
  }
  return plan
}

export function useProjectLint(options: {
  project: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
  subscribeProjectChange?: (listener: () => void) => () => void
  /** Unsaved editor text, linted instead of the file on disk. */
  overlays: () => LintOverlay[]
  /** Settle editor edits before linting. */
  beforeLint?: () => Promise<void>
  /** Capture the document/source owner before a complete run or fix operation. */
  captureOwner?: () => { isCurrent(): boolean } | null
  /** Reactive activation marker used to clear findings and schedule a fresh run. */
  ownerRevision?: () => unknown
  /** Stage text replacements as one undoable, unsaved workspace edit. */
  applyPlan: (
    paths: string[],
    plan: (documents: Array<{ path: string; source: string }>) => Promise<SourceReplacement[]>,
    onProgress?: (progress: WorkspacePlanProgress) => void
  ) => Promise<number>
}) {
  const currentProject = options.currentProject ?? options.project
  const [report, setReport] = createSignal<LintReport | null>(null)
  const [running, setRunning] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  let generation = 0
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: Promise<LintReport | null> | null = null

  function captureOwner() {
    const opened = currentProject()
    const owner = options.captureOwner?.()
    const isCurrent = () =>
      active &&
      currentProject() === opened &&
      (!options.captureOwner || owner?.isCurrent() === true)
    return { opened, isCurrent }
  }

  async function execute(sources?: Map<string, string>): Promise<LintReport | null> {
    const { opened, isCurrent } = captureOwner()
    if (!opened || !isCurrent()) return null
    const current = ++generation
    setRunning(() => true)
    const task = taskProgress.start({
      label: 'Salp check',
      icon: 'check',
      detail: 'Checking project files'
    })
    try {
      await options.beforeLint?.()
      if (!isCurrent()) return null
      const overlays = options.overlays()
      if (sources) for (const { path, text } of overlays) sources.set(path, text)
      if (!isCurrent()) return null
      const result = await opened.session.lint({ categories: IDE_LINT_CATEGORIES, overlays })
      if (!isCurrent()) return null
      // A newer run publishes its own report; callers still get this one.
      if (current === generation) {
        setReport(() => result)
        setError(() => null)
      }
      return result
    } catch (cause) {
      if (current === generation && isCurrent())
        setError(() => (cause instanceof Error ? cause.message : String(cause)))
      return null
    } finally {
      task.finish()
      if (current === generation) setRunning(() => false)
    }
  }

  function start(sources?: Map<string, string>): Promise<LintReport | null> {
    if (timer) clearTimeout(timer)
    timer = undefined
    latest = execute(sources)
    return latest
  }

  const run = () => start()

  /** Include a newer run/save admitted while the original check was running. */
  async function settle(): Promise<LintReport | null> {
    const { isCurrent } = captureOwner()
    if (!isCurrent()) return null
    let pending = run()
    for (;;) {
      const completed = await pending
      if (!isCurrent()) return null
      if (timer) pending = run()
      else if (latest && pending !== latest) pending = latest
      else return completed
    }
  }

  /** Debounced re-run, e.g. after saves. */
  function schedule(delay = 600) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void run()
    }, delay)
  }

  function checkedPlan(
    opened: OpenedProject,
    sources: Map<string, string>,
    fixes: LintFix[],
    isCurrent: () => boolean
  ) {
    return async (documents: Array<{ path: string; source: string }>) => {
      if (!isCurrent()) return []
      for (const { path, source } of documents) {
        if (sources.has(path) && sources.get(path) !== source) return []
      }
      // The report has no source text for disk reads. Verify those fixes on
      // the flushed snapshots the workspace will guard through staging.
      const disk = documents.filter(document => !sources.has(document.path))
      if (disk.length) {
        const checked = await opened.session.lint({
          categories: IDE_LINT_CATEGORIES,
          paths: documents.map(document => document.path),
          overlays: [
            ...Array.from(sources, ([path, text]) => ({ path, text })),
            ...disk.map(({ path, source }) => ({ path, text: source }))
          ]
        })
        if (!isCurrent()) return []
        const offered = new Set(
          checked.diagnostics.flatMap(item => item.fixes?.map(fix => JSON.stringify(fix)) ?? [])
        )
        if (fixes.some(fix => !offered.has(JSON.stringify(fix)))) return []
      }
      return planFixes(fixes, documents)
    }
  }

  /** Lint again, then stage every non-overlapping safe fix. Returns how many applied. */
  async function fixAll(): Promise<number> {
    const { opened, isCurrent } = captureOwner()
    const sources = new Map<string, string>()
    if (!opened || !isCurrent()) return 0
    const task = taskProgress.start({
      label: 'Fix All',
      icon: 'check',
      detail: 'Checking project for safe fixes'
    })
    try {
      const fresh = await start(sources)
      if (!fresh || !isCurrent()) return 0
      task.update({ detail: 'Planning safe fixes' })
      const fixes = safeFixes(fresh.diagnostics)
      if (!fixes.length) return 0
      const paths = [...new Set(fixes.flatMap(fix => fix.edits.map(edit => edit.path)))]
      if (!isCurrent()) return 0
      task.update({ detail: `Staging ${fixes.length} safe fixes in ${paths.length} files` })
      const staged = await options.applyPlan(
        paths,
        checkedPlan(opened, sources, fixes, isCurrent),
        progress => {
          if (isCurrent()) updateWorkspaceTask(task, progress)
        }
      )
      if (!isCurrent()) return 0
      schedule(0)
      return staged ? fixes.length : 0
    } catch (cause) {
      if (isCurrent()) task.fail(cause)
      throw cause
    } finally {
      task.finish()
    }
  }

  /**
   * Lint again, then stage the fix titled `title` of the finding matching
   * `target`, so its offsets match the current text.
   */
  async function applyFix(
    target: LintDiagnostic,
    title: string
  ): Promise<'applied' | 'resolved' | 'failed'> {
    const { opened, isCurrent } = captureOwner()
    const sources = new Map<string, string>()
    if (!opened || !isCurrent()) return 'failed'
    const fresh = await start(sources)
    if (!fresh || !isCurrent()) return 'failed'
    const current = matchingDiagnostic(fresh.diagnostics, target)
    const fix = current?.fixes?.find(candidate => candidate.title === title)
    if (!fix?.edits.length) return 'resolved'
    const paths = [...new Set(fix.edits.map(edit => edit.path))]
    if (!isCurrent()) return 'failed'
    const staged = await options.applyPlan(paths, checkedPlan(opened, sources, [fix], isCurrent))
    if (!isCurrent()) return 'failed'
    schedule(0)
    return staged ? 'applied' : 'failed'
  }

  let boundProject = currentProject()
  let boundRevision = options.ownerRevision?.()
  function retireOwner(opened = currentProject(), revision = options.ownerRevision?.()) {
    if (opened === boundProject && revision === boundRevision) return
    boundProject = opened
    boundRevision = revision
    generation++
    latest = null
    setReport(null)
    setError(null)
    setRunning(false)
    if (timer) clearTimeout(timer)
    timer = undefined
    if (opened) schedule(0)
  }
  // Admission can run immediately after construction; its explicit run replaces
  // this initial scheduled check before any host work starts.
  if (boundProject) schedule(0)
  const stopProject = options.subscribeProjectChange?.(() => retireOwner())
  createEffect(
    () => [options.project(), options.ownerRevision?.()] as const,
    ([opened, revision]) => retireOwner(opened, revision),
    { defer: true }
  )

  onCleanup(() => {
    stopProject?.()
    active = false
    generation++
    latest = null
    if (timer) clearTimeout(timer)
  })

  const problems = createMemo(() => lintProblems(report()))
  const fixable = createMemo(() => safeFixes(report()?.diagnostics ?? []).length)
  return { report, problems, fixable, running, error, run, settle, schedule, fixAll, applyFix }
}
