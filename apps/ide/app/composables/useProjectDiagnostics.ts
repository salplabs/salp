import { createMemo, type Accessor } from '@solidjs/signals'
import type { Diagnostic } from 'vscode-languageserver-protocol'
import type { BuildState } from './useBuildSession'
import { tallyProblems, type ProblemDiagnostic } from '~/utils/problems'

const UNUSED_IGNORE_RULE = 'std/check/unused-ignore'

/**
 * Lint findings without the unused ignores the language server reports too. Extension rules
 * judge ignores for missing extensions in every file they check, also ones it does not read.
 */
function withoutReportedIgnores(
  lint: readonly ProblemDiagnostic[],
  language: readonly Diagnostic[] | undefined
): readonly ProblemDiagnostic[] {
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
 * Providers retain their own lifecycles; aggregation never clears another source.
 * Language diagnostics pass through as published: a problem without a `provider` is theirs.
 */
export function useProjectDiagnostics(options: {
  language: Accessor<ReadonlyMap<string, readonly Diagnostic[]>>
  build: Accessor<BuildState>
  minecraft: Accessor<ReadonlyMap<string, readonly ProblemDiagnostic[]>>
  /** Project setup and plugin rule findings from `salp check`. */
  lint?: Accessor<ReadonlyMap<string, readonly ProblemDiagnostic[]>>
  projectRoot: Accessor<string>
}) {
  const problems = createMemo(() => {
    const result = new Map<string, readonly ProblemDiagnostic[]>()
    const add = (path: string, diagnostics: readonly ProblemDiagnostic[]) => {
      const existing = result.get(path)
      result.set(path, existing ? [...existing, ...diagnostics] : diagnostics)
    }
    const language = options.language()
    for (const [path, diagnostics] of language) add(path, diagnostics)
    for (const [path, diagnostics] of options.lint?.() ?? [])
      add(path, withoutReportedIgnores(diagnostics, language.get(path)))
    for (const diagnostic of options.build().diagnostics) {
      let path = (diagnostic.path ?? '').replace(/\\/g, '/')
      const root = options.projectRoot().replace(/\\/g, '/').replace(/\/$/, '')
      if (root && path.startsWith(`${root}/`)) path = path.slice(root.length + 1)
      if (path.startsWith('/') || /^[A-Za-z]:\//.test(path) || path.split('/').includes('..'))
        path = ''
      add(path, [
        {
          provider: 'build',
          source: 'Build',
          message: diagnostic.message,
          severity: options.build().phase === 'error' ? 1 : 2,
          ...(diagnostic.line
            ? {
                range: {
                  start: { line: diagnostic.line - 1, character: (diagnostic.column ?? 1) - 1 },
                  end: { line: diagnostic.line - 1, character: (diagnostic.column ?? 1) - 1 }
                }
              }
            : {})
        }
      ])
    }
    for (const [path, diagnostics] of options.minecraft()) add(path, diagnostics)
    return result
  })
  const counts = createMemo(
    () => {
      const result = { errors: 0, warnings: 0, infos: 0 }
      for (const diagnostics of problems().values()) {
        const tally = tallyProblems(diagnostics)
        result.errors += tally.errors
        result.warnings += tally.warnings
        result.infos += tally.infos
      }
      return result
    },
    {
      // Problems move with nearly every key, but their number stays.
      equals: (previous, next) =>
        previous.errors === next.errors &&
        previous.warnings === next.warnings &&
        previous.infos === next.infos
    }
  )
  return { problems, counts }
}
