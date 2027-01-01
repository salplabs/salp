import { createMemo, type Accessor } from '@solidjs/signals'
import type { BuildState } from '~/builds/useBuildSession'
import type { ProblemDiagnostic } from '~/workbench/problems/problems'
import { problemsOf, problemSummary, type ProblemTable } from '~/workbench/problems/problemTable'

/**
 * Providers retain their own lifecycles; aggregation never clears another source.
 * Language diagnostics pass through as published: a problem without a `provider` is theirs.
 */
export function useProjectDiagnostics(options: {
  /** Where the language server's problems are already, and whether they are others now. */
  table: ProblemTable
  language: Accessor<unknown>
  build: Accessor<BuildState>
  minecraft: Accessor<ReadonlyMap<string, readonly ProblemDiagnostic[]>>
  /** Project setup and plugin rule findings from `salp check`. */
  lint?: Accessor<ReadonlyMap<string, readonly ProblemDiagnostic[]>>
  projectRoot: Accessor<string>
}) {
  const built = createMemo(() => {
    const result = new Map<string, ProblemDiagnostic[]>()
    const { diagnostics, phase } = options.build()
    const root = options.projectRoot().replace(/\\/g, '/').replace(/\/$/, '')
    for (const diagnostic of diagnostics) {
      let path = (diagnostic.path ?? '').replace(/\\/g, '/')
      if (root && path.startsWith(`${root}/`)) path = path.slice(root.length + 1)
      if (path.startsWith('/') || /^[A-Za-z]:\//.test(path) || path.split('/').includes('..'))
        path = ''
      const problem: ProblemDiagnostic = {
        provider: 'build',
        source: 'Build',
        message: diagnostic.message,
        severity: phase === 'error' ? 1 : 2
      }
      if (diagnostic.line) {
        const start = { line: diagnostic.line - 1, character: (diagnostic.column ?? 1) - 1 }
        problem.range = { start, end: start }
      }
      const list = result.get(path)
      if (list) list.push(problem)
      else result.set(path, [problem])
    }
    return result
  })
  const { table } = options
  const revision = createMemo(() => {
    options.language()
    const lint = options.lint?.()
    if (lint) table.replace('lint', lint)
    table.replace('build', built())
    table.replace('minecraft', options.minecraft())
    return table.revision
  })
  const tallyRevision = createMemo(() => (revision(), table.tallyRevision))
  return {
    problems: createMemo(() => (revision(), problemsOf(table))),
    summary: createMemo(() => (tallyRevision(), problemSummary(table))),
    counts: createMemo(() => (tallyRevision(), { ...table.totals }))
  }
}
