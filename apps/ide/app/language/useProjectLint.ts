import type { WorkspacePlanProgress } from '@salplabs/ide-core/workspace'
import { taskProgress, updateWorkspaceTask } from '~/shell/taskProgress'
import { createMemo, createSignal, onCleanup } from '@solidjs/signals'

import type {
  LintCategory,
  LintDiagnostic,
  LintFix,
  LintOverlay,
  LintReport,
  SourceReplacement
} from '@salplabs/ide-runtime/protocol'
import { lintProblems, matchingDiagnostic, planFixes, safeFixes } from './lintFixes'
import type { ProjectLifetime, ProjectOperation } from '~/project/projectOperation'

/**
 * Language findings already arrive live from the language server (same rule
 * ids, same `salp.check.rules`); the IDE lints the remaining families.
 */
const IDE_LINT_CATEGORIES: LintCategory[] = ['project', 'plugin']

export function useProjectLint(options: {
  lifetime: ProjectLifetime
  /** Unsaved editor text, linted instead of the file on disk. */
  overlays: () => LintOverlay[]
  /** Settle editor edits before linting. */
  beforeLint?: () => Promise<void>
  /** Stage text replacements as one undoable, unsaved workspace edit. */
  applyPlan: (
    paths: string[],
    plan: (documents: Array<{ path: string; source: string }>) => Promise<SourceReplacement[]>,
    onProgress?: (progress: WorkspacePlanProgress) => void
  ) => Promise<number>
}) {
  const [report, setReport] = createSignal<LintReport | null>(null)
  const [running, setRunning] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  let generation = 0
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined

  async function start(sources?: Map<string, string>): Promise<LintReport | null> {
    if (timer) clearTimeout(timer)
    timer = undefined
    const operation = options.lifetime.capture(() => active)
    if (!operation?.isCurrent()) return null
    const { project, isCurrent } = operation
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
      const result = await project.session.lint({ categories: IDE_LINT_CATEGORIES, overlays })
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

  const run = () => start()

  /** Debounced re-run, e.g. after saves. */
  function schedule(delay = 600) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void run()
    }, delay)
  }

  function checkedPlan(
    { project, isCurrent }: ProjectOperation,
    sources: Map<string, string>,
    fixes: LintFix[]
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
        const checked = await project.session.lint({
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
    const operation = options.lifetime.capture(() => active)
    if (!operation?.isCurrent()) return 0
    const { isCurrent } = operation
    const sources = new Map<string, string>()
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
        checkedPlan(operation, sources, fixes),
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
    const operation = options.lifetime.capture(() => active)
    if (!operation?.isCurrent()) return 'failed'
    const { isCurrent } = operation
    const sources = new Map<string, string>()
    const fresh = await start(sources)
    if (!fresh || !isCurrent()) return 'failed'
    const current = matchingDiagnostic(fresh.diagnostics, target)
    const fix = current?.fixes?.find(candidate => candidate.title === title)
    if (!fix?.edits.length) return 'resolved'
    const paths = [...new Set(fix.edits.map(edit => edit.path))]
    if (!isCurrent()) return 'failed'
    const staged = await options.applyPlan(paths, checkedPlan(operation, sources, [fix]))
    if (!isCurrent()) return 'failed'
    schedule(0)
    return staged ? 'applied' : 'failed'
  }

  const checkOpened = () => options.lifetime.capture() && schedule(0)
  onCleanup(
    options.lifetime.onEnd(() => {
      generation++
      setReport(null)
      setError(null)
      setRunning(false)
      if (timer) clearTimeout(timer)
      timer = undefined
      checkOpened()
    })
  )
  checkOpened()

  onCleanup(() => {
    active = false
    generation++
    if (timer) clearTimeout(timer)
  })

  const problems = createMemo(() => lintProblems(report()))
  return { report, problems, running, error, run, schedule, fixAll, applyFix }
}
