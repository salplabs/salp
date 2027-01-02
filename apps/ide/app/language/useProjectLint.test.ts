import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { describe, expect, it, vi } from 'vitest'

import type { LintDiagnostic, LintReport } from '@salplabs/ide-runtime/protocol'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createMissingFixTargets, createProjectLintPlanApplier } from './projectLintOperations'
import { createWorkspaceDocuments } from '../../test/workspace'
import { createProjectLifetime } from '~/project/projectOperation'
import { lintProblems, matchingDiagnostic, planFixes, safeFixes } from './lintFixes'
import { useProjectLint } from './useProjectLint'

function position(line: number, character: number, offset: number) {
  return { line, character, offset }
}

function diagnostic(overrides: Partial<LintDiagnostic> = {}): LintDiagnostic {
  return {
    rule: 'todo/no-todo',
    category: 'plugin',
    severity: 'warning',
    path: 'BP/notes.txt',
    message: 'Remove TODO',
    ...overrides
  }
}

function report(diagnostics: LintDiagnostic[]): LintReport {
  return {
    diagnostics,
    filesChecked: 1,
    errors: diagnostics.filter(item => item.severity === 'error').length,
    warnings: diagnostics.filter(item => item.severity === 'warning').length,
    fixesApplied: 0,
    profile: {
      setupMs: 0,
      projectMs: 0,
      loadMs: 0,
      languageMs: 0,
      pluginMs: 0,
      fixMs: 0,
      cacheHits: 0,
      cacheMisses: 0
    }
  }
}

/** A fix on line 0 at characters `start..end`, with byte `offsets` when
 * text before them is not ASCII. */
const todoFix = (
  start: number,
  end: number,
  newText = 'DONE',
  offsets: [number, number] = [start, end]
) => ({
  title: 'Replace',
  safe: true,
  edits: [
    {
      path: 'BP/notes.txt',
      range: { start: position(0, start, offsets[0]), end: position(0, end, offsets[1]) },
      newText
    }
  ]
})

describe('lint problems', () => {
  it('groups findings by path and keeps project-wide ones at the root', () => {
    const problems = lintProblems(
      report([
        diagnostic({
          range: { start: position(1, 2, 10), end: position(1, 6, 14) },
          help: 'Use DONE'
        }),
        diagnostic({
          rule: 'std/doctor/gitignore',
          category: 'project',
          path: undefined,
          severity: 'error'
        })
      ])
    )
    expect([...problems.keys()]).toEqual(['BP/notes.txt', ''])
    const [todo] = problems.get('BP/notes.txt')!
    expect(todo).toMatchObject({
      provider: 'lint',
      code: 'todo/no-todo',
      severity: 2,
      summary: 'Remove TODO',
      message: 'Remove TODO\nUse DONE',
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } }
    })
    expect(problems.get('')![0]!.severity).toBe(1)
  })
})

describe('lint fixes', () => {
  it('creates only the fix targets that do not exist yet', async () => {
    const create = vi.fn(async () => {})
    const created = await createMissingFixTargets(['.gitignore', 'BP/notes.txt'], {
      exists: async path => path === 'BP/notes.txt',
      create
    })
    expect(created).toEqual(['.gitignore'])
    expect(create).toHaveBeenCalledExactlyOnceWith('.gitignore')
  })

  it('maps UTF-16 positions onto JavaScript indices', () => {
    const source = 'ab\n🙂 TODO\n'
    const fix = todoFix(0, 0)
    fix.edits[0]!.range = { start: position(1, 3, 8), end: position(9, 0, 13) }
    const plan = planFixes([fix], [{ path: 'BP/notes.txt', source }])
    expect(plan[0]?.after).toBe('ab\n🙂 DONE')
  })

  it('keeps the first safe fix and skips overlapping or unsafe ones', () => {
    const fixes = safeFixes([
      diagnostic({ fixes: [todoFix(2, 6)] }),
      diagnostic({ fixes: [todoFix(4, 8)] }),
      diagnostic({ fixes: [{ ...todoFix(10, 12), safe: false }] }),
      diagnostic({ fixes: [todoFix(20, 24, '')] })
    ])
    expect(fixes.map(fix => fix.edits[0]!.range.start.offset)).toEqual([2, 20])
  })

  it('checks fix targets together and creates missing ones in order', async () => {
    const gates: Array<() => void> = []
    const created: string[] = []
    const promise = createMissingFixTargets(['a.txt', 'b.txt', 'c.txt', 'a.txt'], {
      exists: path => new Promise<boolean>(resolve => gates.push(() => resolve(path === 'b.txt'))),
      create: async path => void created.push(path)
    })
    expect(gates).toHaveLength(4)
    for (const release of gates.reverse()) release()
    expect(await promise).toEqual(['a.txt', 'c.txt'])
    expect(created).toEqual(['a.txt', 'c.txt'])
  })

  it('stops creating fix targets after a failure', async () => {
    const create = vi.fn(async () => Promise.reject(new Error('disk full')))
    await expect(
      createMissingFixTargets(['a.txt', 'b.txt'], { exists: async () => false, create })
    ).rejects.toThrow('disk full')
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('handles touching, zero-width, out-of-order, and large safeFixes batches accurately', () => {
    const spanFix = (start: number, end: number, newText = 'X') => todoFix(start, end, newText)
    const edgeFixes = safeFixes([
      diagnostic({ fixes: [spanFix(10, 14)] }),
      diagnostic({ fixes: [spanFix(2, 5)] }),
      // Touching [5, 8] is allowed after [2, 5].
      diagnostic({ fixes: [spanFix(5, 8)] }),
      // Zero-width at start of existing [5, 8] conflicts (start === from).
      diagnostic({ fixes: [spanFix(5, 5)] }),
      // Zero-width inside [10, 14] conflicts.
      diagnostic({ fixes: [spanFix(12, 12)] }),
      // Zero-width at end of [10, 14] is allowed.
      diagnostic({ fixes: [spanFix(14, 14)] }),
      // Same-start zero-width conflicts with [14, 14].
      diagnostic({ fixes: [spanFix(14, 16)] })
    ])
    expect(
      edgeFixes.map(fix => [fix.edits[0]!.range.start.offset, fix.edits[0]!.range.end.offset])
    ).toEqual([
      [10, 14],
      [2, 5],
      [5, 8],
      [14, 14]
    ])

    const count = 4_000
    const largeDiagnostics: LintDiagnostic[] = []
    for (let index = 0; index < count; index++) {
      const start = index * 10
      largeDiagnostics.push(diagnostic({ fixes: [spanFix(start, start + 4)] }))
      // Interleave an overlapping diagnostic that must be rejected.
      largeDiagnostics.push(diagnostic({ fixes: [spanFix(start + 2, start + 6)] }))
    }
    const accepted = safeFixes(largeDiagnostics)
    expect(accepted).toHaveLength(count)
    expect(accepted[0]!.edits[0]!.range.start.offset).toBe(0)
    expect(accepted[count - 1]!.edits[0]!.range.start.offset).toBe((count - 1) * 10)
  })

  it('plans large multi-line, touching, and zero-width edits in one forward pass', () => {
    const lineCount = 3_000
    const lines = Array.from({ length: lineCount }, (_, index) =>
      index % 2 === 0 ? `line ${index} 🙂 TODO end` : `line ${index} keep`
    )
    const source = lines.join('\n')
    const fixes = []
    for (let line = 0; line < lineCount; line += 2) {
      const text = lines[line]!
      const startChar = text.indexOf('TODO')
      const endChar = startChar + 4
      fixes.push({
        title: 'Replace TODO',
        safe: true,
        edits: [
          {
            path: 'BP/large.txt',
            range: {
              start: position(line, startChar, 0),
              end: position(line, endChar, 0)
            },
            newText: `DONE_${line}`
          }
        ]
      })
    }
    // Reverse edit input order and add a touching zero-width insertion at the same start as line 0's edit.
    fixes.reverse()
    const line0Start = lines[0]!.indexOf('TODO')
    fixes.push({
      title: 'Insert prefix',
      safe: true,
      edits: [
        {
          path: 'BP/large.txt',
          range: {
            start: position(0, line0Start, 0),
            end: position(0, line0Start, 0)
          },
          newText: 'PRE:'
        }
      ]
    })

    const planned = planFixes(fixes, [{ path: 'BP/large.txt', source }])
    expect(planned).toHaveLength(1)
    expect(planned[0]!.replacements).toBe(lineCount / 2 + 1)
    const expected = lines
      .map((text, index) => {
        if (index === 0) return text.replace('TODO', 'PRE:DONE_0')
        return index % 2 === 0 ? text.replace('TODO', `DONE_${index}`) : text
      })
      .join('\n')
    expect(planned[0]!.after).toBe(expected)
  })

  it('applies edits from the end so earlier offsets stay valid', () => {
    const source = 'a TODO and TODO'
    const plan = planFixes(
      [todoFix(2, 6), todoFix(11, 15, 'X')],
      [
        { path: 'BP/notes.txt', source },
        { path: 'other', source: 'x' }
      ]
    )
    expect(plan).toEqual([
      { path: 'BP/notes.txt', before: source, after: 'a DONE and X', replacements: 2 }
    ])
  })
})

function openProject(project: OpenedProject | null, documents = createWorkspaceDocuments()) {
  const workspace = createTestProjectWorkspace(project, documents)
  return { workspace, lifetime: createProjectLifetime(workspace, documents) }
}

describe('useProjectLint', () => {
  it('publishes only the latest scheduled check while earlier callers get their own reports', async () => {
    const finishes: Array<(value: LintReport) => void> = []
    const lint = vi.fn(
      () =>
        new Promise<LintReport>(resolve => {
          finishes.push(resolve)
        })
    )
    const { lifetime } = openProject({
      session: { lint }
    } as unknown as OpenedProject)
    const scope = createLifetime()
    const service = scope.run(() =>
      useProjectLint({ lifetime, overlays: () => [], applyPlan: async () => 0 })
    )!
    const first = service.run()
    await vi.waitFor(() => expect(lint).toHaveBeenCalledOnce())
    const newer = service.run()
    await vi.waitFor(() => expect(lint).toHaveBeenCalledTimes(2))
    service.schedule(60_000)
    service.schedule(0)
    await vi.waitFor(() => expect(lint).toHaveBeenCalledTimes(3))
    const fresh = report([diagnostic({ message: 'Missing manifest' })])
    finishes[2]!(fresh)
    await vi.waitFor(() => expect(service.report()).toBe(fresh))
    const second = report([])
    finishes[1]!(second)
    expect(await newer).toBe(second)
    const original = report([])
    finishes[0]!(original)
    expect(await first).toBe(original)
    await whenSettled()
    expect(service.report()).toBe(fresh)
    scope.dispose()
  })
  it('does not lint a retired project with the new project overlays', async () => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const lint = vi.fn()
    const { workspace, lifetime } = openProject({
      session: { lint }
    } as unknown as OpenedProject)
    const scope = createLifetime()
    const service = scope.run(() =>
      useProjectLint({
        lifetime,
        beforeLint: () => gate,
        overlays: () => [],
        applyPlan: async () => 0
      })
    )!
    const waiting = service.run()
    workspace.select(null)
    await whenSettled()
    finish()
    expect(await waiting).toBeNull()
    expect(lint).not.toHaveBeenCalled()
    scope.dispose()
  })

  it('lints project setup and plugin rules with unsaved overlays and stages safe fixes', async () => {
    const source = 'é😀 TODO here'
    const fix = todoFix(4, 8, 'DONE', [7, 11])
    const lint = vi.fn(async () => report([diagnostic({ fixes: [fix] })]))
    const { workspace, lifetime } = openProject({
      session: { lint }
    } as unknown as OpenedProject)
    const applyPlan = vi.fn(
      async (
        paths: string[],
        plan: (documents: Array<{ path: string; source: string }>) => Promise<unknown[]>
      ) => {
        expect(paths).toEqual(['BP/notes.txt'])
        expect(await plan([{ path: 'BP/notes.txt', source }])).toEqual([
          { path: 'BP/notes.txt', before: source, after: 'é😀 DONE here', replacements: 1 }
        ])
        return 1
      }
    )
    const scope = createLifetime()
    const state = scope.run(() =>
      useProjectLint({
        lifetime,
        overlays: () => [{ path: 'BP/notes.txt', text: source }],
        applyPlan
      })
    )!
    await state.run()
    expect(lint).toHaveBeenCalledWith({
      categories: ['project', 'plugin'],
      overlays: [{ path: 'BP/notes.txt', text: source }]
    })
    await whenSettled()
    expect(state.problems().get('BP/notes.txt')).toHaveLength(1)
    expect(safeFixes(state.report()!.diagnostics).length).toBe(1)
    expect(await state.fixAll()).toBe(1)
    expect(applyPlan).toHaveBeenCalledOnce()

    workspace.select(null)
    await whenSettled()
    expect(state.problems().size).toBe(0)
    scope.dispose()
  })

  it("matches the occurrence nearest the finding's old line", () => {
    const at = (line: number) =>
      diagnostic({ range: { start: position(line, 0, 0), end: position(line, 4, 4) } })
    expect(matchingDiagnostic([at(0), at(6), at(12)], at(5))!.range!.start.line).toBe(6)
    expect(matchingDiagnostic([at(0)], diagnostic({ message: 'other' }))).toBeUndefined()
  })

  it.each(['fixAll', 'applyFix'])(
    'preserves text typed while %s is checking the old overlay',
    async command => {
      const path = 'BP/notes.txt'
      const finding = diagnostic({ fixes: [todoFix(0, 4)] })
      const documents = createWorkspaceDocuments()
      documents.open({ path, content: '', preview: false })
      const resource = documents.getResource(path)!
      await resource.commit('TODO')
      let finish!: (result: LintReport) => void
      const pending = new Promise<LintReport>(resolve => {
        finish = resolve
      })
      const lint = vi.fn(async () => report([])).mockReturnValueOnce(pending)
      const opened = { id: 'project', session: { lint } } as unknown as OpenedProject
      const lifetime = createProjectLifetime(createTestProjectWorkspace(opened), documents)
      const scope = createLifetime()
      try {
        const state = scope.run(() =>
          useProjectLint({
            lifetime,
            overlays: () => [{ path, text: resource.source.value }],
            applyPlan: createProjectLintPlanApplier({ lifetime, documents, create: vi.fn() })
          })
        )!
        const fixing = command === 'fixAll' ? state.fixAll() : state.applyFix(finding, 'Replace')
        await vi.waitFor(() =>
          expect(lint).toHaveBeenCalledWith(
            expect.objectContaining({ overlays: [{ path, text: 'TODO' }] })
          )
        )
        await resource.commit('KEEP')
        finish(report([finding]))
        await fixing
        expect(resource.source.value).toBe('KEEP')
      } finally {
        scope.dispose()
        await documents.disposeActivation()
      }
    }
  )

  it('rejects a stale disk finding when the target changed before staging', async () => {
    const path = 'BP/notes.txt'
    const finding = diagnostic({ fixes: [todoFix(0, 4)] })
    const lint = vi.fn(async () => report([])).mockResolvedValueOnce(report([finding]))
    const project = { session: { lint } } as unknown as OpenedProject
    const scope = createLifetime()
    try {
      const state = scope.run(() =>
        useProjectLint({
          lifetime: openProject(project).lifetime,
          overlays: () => [],
          applyPlan: async (_paths, plan) => {
            const replacements = await plan([{ path, source: 'KEEP' }])
            expect(replacements).toEqual([])
            return replacements.length
          }
        })
      )!
      expect(await state.applyFix(finding, 'Replace')).toBe('failed')
      expect(lint).toHaveBeenLastCalledWith(
        expect.objectContaining({
          overlays: [{ path, text: 'KEEP' }]
        })
      )
    } finally {
      scope.dispose()
    }
  })

  it('still fixes when a newer lint run overlaps', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const lint = vi.fn(async () => {
      await gate
      return report([diagnostic({ fixes: [todoFix(2, 6)] })])
    })
    const { lifetime } = openProject({
      session: { lint }
    } as unknown as OpenedProject)
    const applyPlan = vi.fn(async () => 1)
    const scope = createLifetime()
    const state = scope.run(() => useProjectLint({ lifetime, overlays: () => [], applyPlan }))!
    const fixing = state.fixAll()
    const newer = state.run()
    release()
    expect(await fixing).toBe(1)
    await newer
    expect(applyPlan).toHaveBeenCalledOnce()
    scope.dispose()
  })

  it("re-lints and applies the matching finding's fix to the current text", async () => {
    const stale = diagnostic({
      range: { start: position(0, 2, 2), end: position(0, 6, 6) },
      fixes: [todoFix(2, 6)]
    })
    // The text moved since the stale report; the fresh finding has new offsets.
    const fresh = diagnostic({
      range: { start: position(0, 4, 4), end: position(0, 8, 8) },
      fixes: [todoFix(4, 8)]
    })
    const lint = vi.fn(async () => report([fresh]))
    const { lifetime } = openProject({
      session: { lint }
    } as unknown as OpenedProject)
    let planned: unknown
    const applyPlan = vi.fn(
      async (
        _paths: string[],
        plan: (documents: Array<{ path: string; source: string }>) => Promise<unknown[]>
      ) => {
        planned = await plan([{ path: 'BP/notes.txt', source: 'a b TODO' }])
        return 1
      }
    )
    const scope = createLifetime()
    const state = scope.run(() => useProjectLint({ lifetime, overlays: () => [], applyPlan }))!
    expect(await state.applyFix(stale, 'Replace')).toBe('applied')
    expect(planned).toEqual([
      { path: 'BP/notes.txt', before: 'a b TODO', after: 'a b DONE', replacements: 1 }
    ])

    lint.mockResolvedValueOnce(report([]))
    expect(await state.applyFix(stale, 'Replace')).toBe('resolved')
    expect(applyPlan).toHaveBeenCalledOnce()
    scope.dispose()
  })
})

it('does not read replacement overlays or start lint after a same-project document reset during preparation', async () => {
  vi.useFakeTimers()
  const documents = createWorkspaceDocuments()
  let finish!: () => void
  const ready = new Promise<void>(resolve => {
    finish = resolve
  })
  const lint = vi.fn(async () => report([]))
  const { lifetime } = openProject(
    { id: 'same', session: { lint } } as unknown as OpenedProject,
    documents
  )
  const overlays = vi.fn(() => [])
  const scope = createLifetime()
  const state = scope.run(() =>
    useProjectLint({
      lifetime,
      overlays,
      beforeLint: () => ready,
      applyPlan: vi.fn(async () => 0)
    })
  )!
  try {
    const pending = state.run()
    await documents.disposeActivation()
    finish()
    expect(await pending).toBeNull()
    expect(lint).not.toHaveBeenCalled()
    expect(overlays).not.toHaveBeenCalled()
    expect(state.report()).toBeNull()
    expect(state.running()).toBe(false)
    expect(state.error()).toBeNull()
  } finally {
    scope.dispose()
    vi.useRealTimers()
  }
})

it('does not apply a report resolved by a retired controller owner', async () => {
  const documents = createWorkspaceDocuments()
  let finish!: (value: LintReport) => void
  const lint = vi.fn(
    () =>
      new Promise<LintReport>(resolve => {
        finish = resolve
      })
  )
  const project = { id: 'same', session: { lint } } as unknown as OpenedProject
  const applyPlan = vi.fn(async () => 1)
  const scope = createLifetime()
  const state = scope.run(() =>
    useProjectLint({
      lifetime: openProject(project, documents).lifetime,
      overlays: () => [],
      applyPlan
    })
  )!
  try {
    const fixing = state.fixAll()
    await vi.waitFor(() => expect(lint).toHaveBeenCalledOnce())
    finish(report([diagnostic({ fixes: [todoFix(2, 6)] })]))
    // Retire in the same command stack; no UI publication is needed to revoke it.
    documents.startProject(null)
    expect(await fixing).toBe(0)
    expect(applyPlan).not.toHaveBeenCalled()
    expect(project.id).toBe('same')
    expect(state.error()).toBeNull()
  } finally {
    scope.dispose()
    await documents.disposeActivation()
  }
})
