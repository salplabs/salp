import { describe, expect, it, vi } from 'vite-plus/test'
import { collectDiagnostics, verifyAgentChanges, verifyChangesTool } from './verification'
import { validateAgentTextEdits } from '../tools/batchEdits'
import {
  executeIdeTool,
  scopeAgentWorkspace,
  type AgentDiagnostic,
  type AgentWorkspace
} from '../tools/tools'

const old: AgentDiagnostic = {
  path: 'unrelated.json',
  line: 1,
  severity: 'error',
  message: 'Existing error'
}

describe('scoped verification', () => {
  it('includes a newly broken untouched dependent and discloses unavailable check families', async () => {
    const introduced = {
      path: 'BP/entities/dependent.json',
      line: 4,
      severity: 'error' as const,
      message: 'Referenced asset is missing'
    }
    const workspace = {
      diagnostics: vi.fn(async () => [old, introduced]),
      introduced: vi.fn(async () => [introduced]),
      build: vi.fn()
    } as unknown as AgentWorkspace
    const report = await verifyAgentChanges(workspace, [
      { path: 'RP/animations/removed.json', deleted: true }
    ])
    expect(workspace.introduced).toHaveBeenCalledExactlyOnceWith(true)
    expect(workspace.diagnostics).not.toHaveBeenCalled()
    expect(report.introduced).toEqual([introduced])
    expect(report.data.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'text',
          state: 'issues',
          errors: 1,
          checkedPaths: ['RP/animations/removed.json', introduced.path]
        }),
        expect.objectContaining({ kind: 'links', state: 'unavailable' }),
        expect.objectContaining({ kind: 'build', state: 'not_run' }),
        expect.objectContaining({ kind: 'preview', state: 'unavailable' })
      ])
    )
    expect(report.output).not.toContain(old.message)
    expect(workspace.build).not.toHaveBeenCalled()
  })

  it('does not equate binary byte presence or missing analysis with successful content verification', async () => {
    const workspace = {
      diagnostics: async () => [],
      readBytes: async () => new Uint8Array([1])
    } as unknown as AgentWorkspace
    expect((await verifyAgentChanges(workspace, ['RP/texture.png'])).data.checks).toContainEqual(
      expect.objectContaining({
        kind: 'binary',
        state: 'unavailable',
        message: expect.stringContaining('readability alone')
      })
    )
    workspace.diagnostics = async () => {
      throw new Error('Language service not ready')
    }
    const report = await verifyAgentChanges(workspace, [])
    expect(report.ok).toBe(false)
    expect(report.data.checks[0]).toMatchObject({ state: 'unavailable' })
  })

  it('says so where it cannot tell which problems the changes add', async () => {
    const workspace = { diagnostics: async () => [old] } as unknown as AgentWorkspace
    const report = await verifyAgentChanges(workspace, ['a.json'])
    expect(report.output).toContain('is unknown')
    expect(await verifyChangesTool(workspace, { paths: ['../outside'] })).toMatchObject({
      ok: false
    })
    expect(await verifyChangesTool(workspace, { paths: ['a.json'], build: true })).toMatchObject({
      ok: false
    })
  })

  it('discloses pending diagnostics without a successful check', async () => {
    const pending = await collectDiagnostics({ diagnostics: () => new Promise(() => {}) }, true, 1)
    expect(pending).toMatchObject({ available: false, pending: true })
  })
})

describe('audio paths', () => {
  const paths = ['sound.mp3', 'sound.M4A', 'sound.flac']
  it.each(paths)('rejects %s in text edits and guards', path => {
    const edit = { path, expectedSource: null, source: 'text' }
    expect(validateAgentTextEdits([edit])).toMatchObject({
      error: expect.stringContaining('binary')
    })
    expect(
      validateAgentTextEdits([{ ...edit, path: 'a.txt' }], [{ path, expectedSource: null }])
    ).toMatchObject({ error: expect.stringContaining('binary') })
  })
  it('does not read audio as text to fill in a missing precondition', async () => {
    const workspace = {
      readText: vi.fn(async () => 'old'),
      batch: { apply: vi.fn() },
      diagnostics: async () => []
    } as unknown as AgentWorkspace
    for (const edit of [{ contents: 'text' }, { old_string: 'old', new_string: 'new' }]) {
      expect(
        await executeIdeTool(workspace, 'ApplyEdits', { edits: [{ path: paths[0], ...edit }] })
      ).toMatchObject({ ok: false, output: expect.stringContaining('binary') })
    }
    expect(workspace.readText).not.toHaveBeenCalled()
  })
  it('checks audio paths as binary files', async () => {
    const workspace = {
      readBytes: vi.fn(async () => new Uint8Array([1])),
      diagnostics: async () => []
    } as unknown as AgentWorkspace
    const report = await verifyAgentChanges(workspace, paths)
    expect(report.data.checks).toContainEqual(
      expect.objectContaining({ kind: 'binary', checkedPaths: paths, state: 'unavailable' })
    )
  })
})

describe('bounded batch admission', () => {
  it('rejects malformed, duplicated, oversized and binary plans before reads or writes', async () => {
    const methods = { batch: { apply: vi.fn() }, diagnostics: vi.fn() }
    const workspace = methods as unknown as AgentWorkspace
    for (const edits of [
      [
        { path: 'a.txt', expected_source: null, source: 'x' },
        { path: './a.txt', expected_source: null, source: 'y' }
      ],
      [{ path: 'texture.png', expected_source: null, source: 'x' }],
      [{ path: 'a.txt', expected_source: null, source: 'x'.repeat(512_001) }],
      [{ path: 'a.txt', expected_source: null, expectedSource: 'ignored', source: 'x' }]
    ])
      expect(await executeIdeTool(workspace, 'ApplyEdits', { edits })).toMatchObject({
        ok: false,
        output: expect.stringContaining('Nothing was read or written')
      })
    expect(methods.batch.apply).not.toHaveBeenCalled()
    expect(methods.diagnostics).not.toHaveBeenCalled()
    expect(
      validateAgentTextEdits(
        Array.from({ length: 33 }, (_, index) => ({
          path: `${index}.txt`,
          expectedSource: null,
          source: ''
        }))
      )
    ).toHaveProperty('error')
  })

  it('bounds independent reads and never starts queued reads after turn cancellation', async () => {
    let running = 0,
      maximum = 0,
      current = true
    const releases: Array<() => void> = []
    const readText = vi.fn(async () => {
      running++
      maximum = Math.max(maximum, running)
      await new Promise<void>(resolve => releases.push(resolve))
      running--
      return 'source'
    })
    const workspace = scopeAgentWorkspace({ readText } as unknown as AgentWorkspace, () => current)
    const results = Promise.allSettled(
      Array.from({ length: 8 }, (_, index) => workspace.readText(`${index}.txt`))
    )
    await vi.waitFor(() => expect(releases).toHaveLength(4))
    current = false
    for (const release of releases) release()
    expect((await results).every(result => result.status === 'rejected')).toBe(true)
    expect(readText).toHaveBeenCalledTimes(4)
    expect(maximum).toBe(4)
  })

  it('releases queued read waiters immediately when the turn aborts', async () => {
    const control = new AbortController()
    const releases: Array<() => void> = []
    const readText = vi.fn(async () => {
      await new Promise<void>(resolve => releases.push(resolve))
      return 'source'
    })
    const workspace = scopeAgentWorkspace(
      { readText } as unknown as AgentWorkspace,
      () => true,
      control.signal
    )
    const running = Array.from({ length: 4 }, () => workspace.readText('a.txt'))
    const queued = Array.from({ length: 4 }, () => workspace.readText('b.txt'))
    const completed = Promise.allSettled(running)
    const cancelled = Promise.allSettled(queued)
    control.abort()
    expect((await cancelled).every(result => result.status === 'rejected')).toBe(true)
    expect(readText).toHaveBeenCalledTimes(4)
    for (const release of releases) release()
    await completed
  })
})

it('validates every read guard and the shared UTF-8 budget before project reads', async () => {
  const workspace = { batch: { apply: vi.fn() }, diagnostics: vi.fn() } as unknown as AgentWorkspace
  const edits = [{ path: 'a.txt', expected_source: null, source: 'x' }]
  for (const guards of [
    null,
    [{ path: '../outside', expected_source: null }],
    [{ path: 'a.txt', expected_source: null }],
    [
      { path: 'read.txt', expected_source: null },
      { path: './read.txt', expected_source: null }
    ],
    [{ path: 'read.png', expected_source: null }],
    [{ path: 'read.txt' }],
    [{ path: 'read.txt', expected_source: '\0' }],
    [{ path: 'read.txt', expected_source: null, source: 'unexpected write' }],
    [{ path: 'read.txt', expected_source: null, expectedSource: 'unexpected field' }],
    Array.from({ length: 33 }, (_, index) => ({ path: `${index}.txt`, expected_source: null }))
  ]) {
    expect(await executeIdeTool(workspace, 'ApplyEdits', { edits, guards })).toMatchObject({
      ok: false,
      output: expect.stringContaining('Nothing was read or written')
    })
  }
  expect(
    validateAgentTextEdits(
      [{ path: 'a.txt', expectedSource: null, source: 'é'.repeat(128_000) }],
      [{ path: 'read.txt', expectedSource: 'é'.repeat(128_001) }]
    )
  ).toHaveProperty('error')
  expect(workspace.batch!.apply).not.toHaveBeenCalled()
  expect(workspace.diagnostics).not.toHaveBeenCalled()
})
