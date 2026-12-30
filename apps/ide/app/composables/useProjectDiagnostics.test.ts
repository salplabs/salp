import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'
import { expect, it } from 'vitest'

import type { Diagnostic } from 'vscode-languageserver-protocol'
import { useProjectDiagnostics } from './useProjectDiagnostics'
import type { BuildState } from './useBuildSession'
import { initialBuildState } from '~/utils/buildState'
import { groupProblems, type ProblemDiagnostic } from '~/utils/problems'
import { ProblemTable } from '~/utils/problemTable'

/** What the language service has: a table with its problems, and a signal for other ones. */
function languageProblems(problems: Record<string, Diagnostic[]>) {
  const table = new ProblemTable()
  const [language, setRevision] = createSignal(0)
  const publish = (problems: Record<string, Diagnostic[]>) => {
    for (const [path, list] of Object.entries(problems)) table.set('language', path, list)
    setRevision(table.revision)
  }
  for (const [path, list] of Object.entries(problems)) table.set('language', path, list)
  return { table, language, publish }
}

function emptyBuild(): BuildState {
  return {
    ...initialBuildState(),
    stats: null,
    diagnostics: [],
    overwrite: null,
    trigger: 'manual'
  }
}

it('aggregates independent sources and filters provider tags', async () => {
  const owner = createLifetime()
  const { publish, ...language } = languageProblems({
    'BP/a.json': [
      {
        message: 'Schema',
        severity: 1,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
      }
    ]
  })
  const build = createSignal<BuildState>({
    ...initialBuildState(),
    phase: 'error',
    stats: null,
    diagnostics: [{ kind: 'salpDiagnostic', path: '/project/BP/a.json', message: 'Build failed' }],
    overwrite: null,
    trigger: 'manual'
  })
  const minecraft = createSignal(
    new Map<string, ProblemDiagnostic[]>([
      ['', [{ provider: 'minecraft', severity: 2, message: 'Runtime warning', occurrences: 5 }]]
    ])
  )
  const diagnostics = owner.run(() =>
    useProjectDiagnostics({
      ...language,
      build: build[0],
      minecraft: minecraft[0],
      projectRoot: createSignal('/project' as const)[0]
    })
  )
  expect(diagnostics.counts()).toEqual({ errors: 2, warnings: 1, infos: 0 })
  expect(groupProblems(diagnostics.problems(), { sources: new Set(['minecraft']) })).toMatchObject([
    { path: '', name: 'Project / runtime', items: [{ line: null, occurrences: 5 }] }
  ])
  expect(diagnostics.summary().get('')).toBeUndefined()
  expect(diagnostics.summary().get('BP')).toEqual({ severity: 1, count: 2 })
  publish({ 'BP/a.json': [] })
  await whenSettled()
  expect(diagnostics.counts()).toEqual({ errors: 1, warnings: 1, infos: 0 })
  build[1](emptyBuild)
  await whenSettled()
  expect(diagnostics.counts()).toEqual({ errors: 0, warnings: 1, infos: 0 })
  owner.dispose()
})

it('keeps unchanged language files identity-stable across flushes', async () => {
  const owner = createLifetime()
  const unchanged: Diagnostic[] = [
    {
      message: 'Schema',
      severity: 1,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    }
  ]
  const { publish, ...language } = languageProblems({ 'BP/a.json': unchanged })
  const diagnostics = owner.run(() =>
    useProjectDiagnostics({
      ...language,
      build: createSignal(emptyBuild())[0],
      minecraft: createSignal(new Map<string, ProblemDiagnostic[]>())[0],
      projectRoot: createSignal('/project' as const)[0]
    })
  )
  const before = diagnostics.problems().get('BP/a.json')
  const { counts, summary } = diagnostics
  const badges = summary()
  publish({
    'BP/b.json': [
      {
        message: 'New',
        severity: 2,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
      }
    ]
  })
  await whenSettled()
  expect(diagnostics.problems().get('BP/a.json')).toBe(before)
  expect(before).toBe(unchanged)
  expect(
    groupProblems(diagnostics.problems(), { sources: new Set(['language']) })[0]?.items[0]
  ).toMatchObject({ provider: 'language', message: 'Schema' })
  expect(counts()).toEqual({ errors: 1, warnings: 1, infos: 0 })
  expect(summary()).not.toBe(badges)
  // Whatever only counts problems stays as it is when one moves.
  const [sameCounts, sameBadges, shown] = [counts(), summary(), diagnostics.problems()]
  publish({ 'BP/a.json': unchanged.map(item => ({ ...item, message: 'Moved' })) })
  await whenSettled()
  expect(counts()).toBe(sameCounts)
  expect(summary()).toBe(sameBadges)
  expect(diagnostics.problems()).not.toBe(shown)
  owner.dispose()
})

it('shows an unused ignore once when the language server and lint both report it', () => {
  const owner = createLifetime()
  const at = (line: number) => ({
    code: 'std/check/unused-ignore',
    message: 'No extension `later` is installed.',
    severity: 2 as const,
    range: { start: { line, character: 2 }, end: { line, character: 12 } }
  })
  const lint = (line: number): ProblemDiagnostic => ({ ...at(line), provider: 'lint' })
  const diagnostics = owner.run(() =>
    useProjectDiagnostics({
      ...languageProblems({ 'BP/a.mcfunction': [at(0)] }),
      build: createSignal(emptyBuild())[0],
      minecraft: createSignal(new Map<string, ProblemDiagnostic[]>())[0],
      lint: createSignal(
        new Map([
          ['BP/a.mcfunction', [lint(0), lint(4)]],
          ['BP/notes.txt', [lint(0)]]
        ])
      )[0],
      projectRoot: createSignal('/project' as const)[0]
    })
  )
  expect(diagnostics.problems().get('BP/a.mcfunction')).toEqual([at(0), lint(4)])
  expect(diagnostics.problems().get('BP/notes.txt')).toEqual([lint(0)])
  owner.dispose()
})
