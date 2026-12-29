import { createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { describe, expect, it, vi } from 'vitest'
import { whenSettled } from '~/runtime/settled'
import { createNotices } from './notices'
import type { NoticeDependencies } from './serviceContracts'

function fixture() {
  const project = createTestProjectWorkspace<object | null>({ id: 'one' })
  const retainedPaths = createSignal(['draft.json'])
  const conflictPaths = createSignal(['file.json'])
  const conflictChoices = createSignal([{ path: 'file.json', canUseDisk: false }])
  const choices = createSignal([
    { path: '__opened__/one', label: 'one.json', displayPath: '/tmp/one.json' }
  ])
  const [resourceRevision, publishRevision] = createSignal(1)
  const resource = {
    revision: {
      get value() {
        return resourceRevision()
      }
    }
  }
  const revise = () => publishRevision(revision => revision + 1)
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
        resources: { forPath: () => [resource] }
      }
    }
  } as unknown as NoticeDependencies
  const scope = createLifetime()
  const report = vi.fn()
  const notices = scope.run(() => createNotices(page, report))!
  return { notices, scope, project, recovery, conflicts, report, revise }
}

describe('workspace notices', () => {
  it('runs one decision at a time', async () => {
    const f = fixture()
    const retry = Promise.withResolvers<void>()
    f.recovery.retry.mockReturnValue(retry.promise)
    const running = f.notices.recovery.retry()
    await whenSettled()
    expect(f.notices.recovery.busy()).toBe(true)
    expect(f.notices.files.busy()).toBe(true)
    await f.notices.recovery.download()
    expect(f.recovery.download).not.toHaveBeenCalled()
    retry.resolve()
    await running
    await whenSettled()
    expect(f.notices.recovery.busy()).toBe(false)
    await f.notices.recovery.resolve('file.json', false)
    expect(f.recovery.resolveConflict).toHaveBeenCalledExactlyOnceWith('file.json', false)
    f.scope.dispose()
  })

  it('voids earlier decisions when the project or a named file changes', async () => {
    const f = fixture()
    const first = f.notices.revision()
    f.revise()
    await whenSettled()
    const second = f.notices.revision()
    expect(second).not.toBe(first)
    const retry = Promise.withResolvers<void>()
    f.recovery.retry.mockReturnValueOnce(retry.promise)
    const running = f.notices.recovery.retry()
    f.project.select(() => ({ id: 'two' }))
    await whenSettled()
    expect(f.notices.revision()).not.toBe(second)
    // The next project neither waits for that decision nor hears that it failed.
    expect(f.notices.recovery.busy()).toBe(false)
    retry.reject(new Error('Too late'))
    await running
    expect(f.report).not.toHaveBeenCalled()
    f.scope.dispose()
    await f.notices.recovery.discard()
    expect(f.recovery.discardRetained).not.toHaveBeenCalled()
  })

  it('reports a failed decision and takes it again', async () => {
    const f = fixture()
    f.conflicts.resolve.mockRejectedValueOnce(new Error('Read failed'))
    await f.notices.files.resolve('__opened__/one', false)
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({ message: 'Read failed' }))
    await whenSettled()
    await f.notices.files.resolve('__opened__/one', false)
    expect(f.conflicts.resolve).toHaveBeenCalledTimes(2)
    expect(f.recovery.resolveConflict).not.toHaveBeenCalled()
    f.scope.dispose()
  })
})
