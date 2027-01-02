import { describe, expect, it, vi } from 'vite-plus/test'
import { WorkspaceResourceRegistry, type WorkspaceResource } from './workspaceResourceRegistry'

type MockEditableResource = WorkspaceResource & {
  readonly dirty: { value: boolean }
  markClean(): void
  save(): Promise<boolean>
  revert(): Promise<boolean>
  discard?: () => Promise<boolean>
}

function createEditableResource(
  identity: string,
  options: {
    dirty?: boolean
    save?: () => Promise<boolean>
    revert?: () => Promise<boolean>
    discard?: () => Promise<boolean>
  } = {}
): MockEditableResource {
  const dirty = { value: options.dirty ?? true }
  return {
    kind: 'document',
    identity,
    revision: { value: 0 },
    dirty,
    hasUnsavedChangesNow: () => dirty.value,
    markClean() {
      dirty.value = false
    },
    save:
      options.save ??
      (async () => {
        dirty.value = false
        return true
      }),
    revert:
      options.revert ??
      (async () => {
        dirty.value = false
        return true
      }),
    ...(options.discard ? { discard: options.discard } : {}),
    dispose() {}
  }
}

describe('WorkspaceResourceRegistry saveAll', () => {
  it('runs saveAll in parallel, aggregates failures in order, and stops queued work on stale activation', async () => {
    const registry = new WorkspaceResourceRegistry({ normalizePath: path => path })
    const releases = new Map<string, () => void>()
    let active = 0
    let maxActive = 0
    const errA = new Error('save a failed')
    const errC = new Error('save c failed')

    for (const [id, error] of [
      ['a', errA],
      ['b', null],
      ['c', errC]
    ] as const) {
      const resource = createEditableResource(`doc:${id}`, {
        save: async () => {
          active++
          maxActive = Math.max(maxActive, active)
          await new Promise<void>(resolve => releases.set(id, resolve))
          active--
          if (error) throw error
          resource.markClean()
          return true
        }
      })
      registry.acquire(resource.identity, () => resource)
    }

    const saving = registry.saveAll()
    await vi.waitFor(() => expect(releases.size).toBe(3))
    expect(maxActive).toBe(3)
    // Finish c before a to verify AggregateError preserves deterministic resource order.
    releases.get('c')!()
    releases.get('b')!()
    releases.get('a')!()

    await expect(saving).rejects.toMatchObject({
      message: 'Could not save all workspace resources',
      errors: [errA, errC]
    })

    // Verify bounded saveAll stops launching queued resources once assertCurrent throws.
    registry.clear()
    const started: string[] = []
    const pendingReleases: Array<() => void> = []
    for (let index = 0; index < 10; index++) {
      const id = `doc:${index}`
      const resource = createEditableResource(id, {
        save: async () => {
          started.push(id)
          await new Promise<void>(resolve => pendingReleases.push(resolve))
          resource.markClean()
          return true
        }
      })
      registry.acquire(id, () => resource)
    }
    let current = true
    const staleSave = registry.saveAll(() => {
      if (!current) throw new Error('Workspace operation is stale')
    })
    await vi.waitFor(() => expect(started).toHaveLength(8))
    current = false
    pendingReleases.splice(0).forEach(release => release())
    await expect(staleSave).rejects.toThrow('Workspace operation is stale')
    expect(started).toHaveLength(8)
  })
})

function sharedFiles(count: number) {
  const registry = new WorkspaceResourceRegistry({ normalizePath: path => path })
  const step = registry.transactions.create()
  const entries = vi.fn((direction: 'undo' | 'redo') => (direction === 'undo' ? [step] : []))
  const handles = Array.from({ length: count }, (_, index) => {
    const resource = {
      ...createEditableResource(String(index), { dirty: false }),
      transactionEntries: entries,
      canStageTransaction: () => true,
      stageTransaction() {},
      separateTransaction() {},
      dropTransaction() {},
      publishSource: async () => {},
      reserveTransaction: () => ({ ready: Promise.resolve(), release() {} })
    }
    step.members.add(resource)
    return registry.acquire(resource.identity, () => resource)
  })
  return { registry, step, handles, entries }
}

it('visits a shared undo step once when a member closes', () => {
  const { registry, handles, entries } = sharedFiles(10)
  handles[0]!.release()
  expect(registry.list()).toHaveLength(handles.length)
  expect(entries.mock.calls.length).toBeLessThanOrEqual(4 * handles.length)
  registry.clear()
})

it.each(['save', 'discard', 'revert'] as const)(
  'keeps text edited after close until %s',
  async operation => {
    const { registry, step, handles, entries } = sharedFiles(2)
    const closed = handles[0]!
    const { resource } = closed
    const dispose = vi.spyOn(resource, 'dispose')
    closed.release()
    resource.dirty.value = true
    entries.mockReturnValue([])
    registry.transactions.leave(step, resource, 'undo')
    await Promise.resolve()
    expect(dispose).not.toHaveBeenCalled()
    expect(await registry[operation]([resource])).toBe(true)
    expect(dispose).toHaveBeenCalledOnce()
    expect(registry.list()).toEqual([handles[1]!.resource])
    registry.clear()
  }
)

it('collects only the closed files that Save All wrote successfully', async () => {
  const { registry, step, handles, entries } = sharedFiles(3)
  const [first, second] = handles
  for (const handle of [first!, second!]) {
    handle.release()
    handle.resource.dirty.value = true
  }
  entries.mockReturnValue([])
  registry.transactions.leave(step, first!.resource, 'undo')
  vi.spyOn(second!.resource, 'save').mockRejectedValueOnce(new Error('disk full'))
  await expect(registry.saveAll()).rejects.toThrow('Could not save all')
  expect(registry.list()).toEqual([second!.resource, handles[2]!.resource])
  await registry.saveAll()
  expect(registry.list()).toEqual([handles[2]!.resource])
  registry.clear()
})

it('leaves edits made during Save All unsaved without an error', async () => {
  const registry = new WorkspaceResourceRegistry({ normalizePath: path => path })
  const revision = { value: 0 }
  const typing = createEditableResource('typing', {
    save: async () => {
      revision.value++
      return false
    }
  })
  registry.acquire('typing', () => ({ ...typing, revision }))
  await registry.saveAll()
  const refusing = createEditableResource('refusing', { save: async () => false })
  registry.acquire('refusing', () => refusing)
  await expect(registry.saveAll()).rejects.toMatchObject({
    errors: [new Error('Unsaved changes remain: refusing')]
  })
  registry.clear()
})
