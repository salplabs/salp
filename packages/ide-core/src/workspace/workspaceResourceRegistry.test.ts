import { describe, expect, it, vi } from 'vite-plus/test'
import { WorkspaceResourceRegistry, type WorkspaceResource } from './workspaceResourceRegistry'

type MockEditableResource = WorkspaceResource & {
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
    hasUnsavedChanges: () => dirty.value,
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

it('visits a shared undo step once when a member closes', () => {
  const registry = new WorkspaceResourceRegistry({ normalizePath: path => path })
  const step = registry.transactions.create()
  const entries = vi.fn((direction: 'undo' | 'redo') => (direction === 'undo' ? [step] : []))
  const handles = Array.from({ length: 10 }, (_, index) => {
    const resource = {
      ...createEditableResource(String(index)),
      transactionEntries: entries,
      canStageTransaction: () => true,
      stageTransaction() {},
      publishSource: async () => {},
      reserveTransaction: () => ({ ready: Promise.resolve(), release() {} })
    }
    step.members.add(resource)
    return registry.acquire(resource.identity, () => resource)
  })
  handles[0]!.release()
  expect(registry.list()).toHaveLength(handles.length)
  expect(entries.mock.calls.length).toBeLessThanOrEqual(4 * handles.length)
  registry.clear()
})
