import { createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { describe, expect, it, vi } from 'vitest'
import { useWorkbenchNotices } from './noticeBridge'
import type { NoticeDependencies } from './serviceContracts'

function fixture() {
  const project = createTestProjectWorkspace<object | null>({ id: 'one' })
  const retainedPaths = createSignal(['draft.json'])
  const conflictPaths = createSignal(['file.json'])
  const conflictChoices = createSignal([{ path: 'file.json', canUseDisk: false }])
  const choices = createSignal([
    { path: '__opened__/one', label: 'one.json', displayPath: '/tmp/one.json' }
  ])
  let acceptedRevision = 1
  const [resourceRevision, publishRevision] = createSignal(1)
  const resource = {
    revision: {
      get value() {
        return resourceRevision()
      }
    },
    snapshot: () => ({ revision: acceptedRevision })
  }
  const revise = () => {
    acceptedRevision++
    publishRevision(acceptedRevision)
  }
  const recovery = {
    retainedPaths,
    conflictPaths: conflictPaths[0],
    conflictChoices: conflictChoices[0],
    busy: createSignal(false),
    error: createSignal<string | null>(null),
    retry: vi.fn(),
    download: vi.fn(),
    discardRetained: vi.fn(),
    resolveConflict: vi.fn()
  }
  const conflicts = {
    choices: choices[0],
    busy: createSignal(false),
    error: createSignal<string | null>(null),
    resolve: vi.fn()
  }
  const page = {
    library: { workspace: project, recovery },
    files: { conflicts },
    shell: { hasProject: true },
    editor: {
      documents: {
        activationRevision: () => 1,
        controller: { revision: 1 },
        resources: { forPath: () => [resource] }
      }
    }
  } as unknown as NoticeDependencies
  const scope = createLifetime()
  const report = vi.fn()
  const bridge = scope.run(() => useWorkbenchNotices(page, report))!
  return { bridge, scope, project, recovery, conflicts, resource, report, revise }
}
describe('canonical notice bridge', () => {
  it('preserves unavailable disk choices and admits each semantic action only once while pending', async () => {
    const f = fixture()
    const revision = f.bridge.snapshot().revision
    await f.bridge.run({ revision, kind: 'recovery', path: 'file.json', useDisk: true })
    expect(f.recovery.resolveConflict).not.toHaveBeenCalled()
    let finish!: () => void
    f.recovery.retry.mockReturnValue(
      new Promise<void>(resolve => {
        finish = resolve
      })
    )
    const pending = f.bridge.run({ revision, kind: 'retry' })
    await f.bridge.run({ revision, kind: 'download' })
    expect(f.recovery.retry).toHaveBeenCalledOnce()
    expect(f.recovery.download).not.toHaveBeenCalled()
    finish()
    await pending
    await f.bridge.run({ revision, kind: 'recovery', path: 'file.json', useDisk: false })
    expect(f.recovery.resolveConflict).toHaveBeenCalledExactlyOnceWith('file.json', false)
    f.scope.dispose()
  })
  it('rejects project replacement, changed resource revision and disposed confirmations', async () => {
    const f = fixture()
    const old = f.bridge.snapshot().revision
    f.project.select(() => ({ id: 'two' }))
    await f.bridge.run({ revision: old, kind: 'discard' })
    expect(f.recovery.discardRetained).not.toHaveBeenCalled()
    const current = f.bridge.snapshot().revision
    f.revise()
    await f.bridge.run({ revision: current, kind: 'file', path: '__opened__/one', useDisk: true })
    expect(f.conflicts.resolve).not.toHaveBeenCalled()
    const last = f.bridge.snapshot().revision
    f.scope.dispose()
    await f.bridge.run({ revision: last, kind: 'discard' })
    expect(f.recovery.discardRetained).not.toHaveBeenCalled()
  })
  it('delegates opened-file conflicts independently and preserves errors for retry', async () => {
    const f = fixture()
    f.conflicts.resolve.mockRejectedValueOnce(new Error('Read failed'))
    const action = {
      revision: f.bridge.snapshot().revision,
      kind: 'file' as const,
      path: '__opened__/one',
      useDisk: false
    }
    await f.bridge.run(action)
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({ message: 'Read failed' }))
    await f.bridge.run(action)
    expect(f.conflicts.resolve).toHaveBeenCalledTimes(2)
    expect(f.recovery.resolveConflict).not.toHaveBeenCalled()
    f.scope.dispose()
  })
})
