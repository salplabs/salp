import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { AgentWorkspace } from './tools'
import { executeIdeTool, scopeAgentWorkspace } from './tools'
import { applyAgentEdits } from './batchEdits'
import {
  captureTextRevision,
  compactToolOutput,
  readToolResult,
  resolveTextRevision
} from './toolSnapshots'
import { sanitizeToolResult } from '@salplabs/agent-host/toolBroker'

afterEach(() => vi.useRealTimers())

it('binds revisions to exact paths, workspace owners, age and bounded storage', () => {
  vi.useFakeTimers()
  const workspace = {} as AgentWorkspace
  const revision = captureTextRevision(workspace, 'a.json', 'before')!
  expect(resolveTextRevision(workspace, 'a.json', revision)).toBe('before')
  expect(resolveTextRevision(workspace, 'b.json', revision)).toBeUndefined()
  expect(resolveTextRevision({} as AgentWorkspace, 'a.json', revision)).toBeUndefined()
  vi.advanceTimersByTime(15 * 60_000 + 1)
  expect(resolveTextRevision(workspace, 'a.json', revision)).toBeUndefined()
  const evicted = captureTextRevision(workspace, 'a.json', 'old')!
  for (let index = 0; index < 33; index++)
    captureTextRevision(workspace, `file${index}.json`, String(index))
  expect(resolveTextRevision(workspace, 'a.json', evicted)).toBeUndefined()
  expect(captureTextRevision(workspace, 'large.json', 'é'.repeat(500_001))).toBeUndefined()
})

it('retires snapshots on cancellation even when the project owner is unchanged', () => {
  const controller = new AbortController()
  const workspace = scopeAgentWorkspace({} as AgentWorkspace, () => true, controller.signal)
  const revision = captureTextRevision(workspace, 'a.json', 'before')!
  controller.abort()
  expect(resolveTextRevision(workspace, 'a.json', revision)).toBeUndefined()
  expect(captureTextRevision(workspace, 'a.json', 'after')).toBeUndefined()
})

it('resolves revision edits and read guards into exact canonical preconditions, retaining conflicts', async () => {
  const apply = vi.fn(async () => {})
  const workspace = { batch: { apply }, diagnostics: async () => [] } as unknown as AgentWorkspace
  const revision = captureTextRevision(workspace, 'a.json', '{}')!
  const guard = captureTextRevision(workspace, 'guard.json', 'guard')!
  const result = await applyAgentEdits(workspace, {
    edits: [{ path: 'a.json', expected_revision: revision, contents: '{"new":true}' }],
    guards: [{ path: 'guard.json', expected_revision: guard }]
  })
  expect(result.ok).toBe(true)
  expect(apply).toHaveBeenCalledWith(
    [{ path: 'a.json', expectedSource: '{}', source: '{"new":true}' }],
    undefined,
    [{ path: 'guard.json', expectedSource: 'guard' }]
  )
  apply.mockClear()
  expect(
    (
      await applyAgentEdits(workspace, {
        edits: [
          { path: 'a.json', expected_revision: revision, expected_source: '{}', contents: '{}' }
        ]
      })
    ).data?.error?.code
  ).toBe('INVALID_ARGUMENT')
  expect(
    (
      await applyAgentEdits(workspace, {
        edits: [{ path: 'other.json', expected_revision: revision, contents: '{}' }]
      })
    ).data?.error?.code
  ).toBe('REVISION_EXPIRED')
  // More than fit are refused, not cut off.
  const many = Array.from({ length: 129 }, () => ({
    path: 'a.json',
    old_string: 'a',
    new_string: 'b'
  }))
  expect((await applyAgentEdits(workspace, { edits: many })).output).toContain('at most 128 edits')
  expect(apply).not.toHaveBeenCalled()
})

it('issues revisions on Read without echoing source and pages results losslessly through sanitization', async () => {
  const workspace = {
    readText: async () => '{}',
    isCurrent: () => true
  } as unknown as AgentWorkspace
  const result = await executeIdeTool(workspace, 'Read', { path: 'a.json' })
  expect(resolveTextRevision(workspace, 'a.json', result.data?.revisions?.[0]?.after)).toBe('{}')
  const output = 'Aé🌱\n'.repeat(8000)
  const compact = sanitizeToolResult(
    compactToolOutput(workspace, {
      ok: false,
      output,
      data: {
        version: 1,
        error: { code: 'CHECK_FAILED' },
        checks: [{ kind: 'text', state: 'issues' }]
      }
    })
  )
  expect(compact.data?.error?.code).toBe('CHECK_FAILED')
  expect(compact.data?.checks?.[0]?.state).toBe('issues')
  expect(compact.data?.completeness?.complete).toBe(false)
  const handle = compact.data!.result!.handle
  let recovered = ''
  let offset = 0
  do {
    const page = await executeIdeTool(workspace, 'ReadToolResult', { handle, offset, limit: 12000 })
    recovered += page.output
    offset = page.data?.result?.nextOffset ?? output.length
  } while (offset < output.length)
  expect(recovered).toBe(output)
  expect(readToolResult({} as AgentWorkspace, { handle }).data?.error?.code).toBe('RESULT_EXPIRED')
  expect(readToolResult(workspace, { handle, offset: -1 }).data?.error?.code).toBe(
    'INVALID_ARGUMENT'
  )
  expect(compactToolOutput(workspace, compact)).toEqual(compact)
})
