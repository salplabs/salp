import { Text } from '@salpland/pegea/document'
import { SourceText } from './sourceText'
import { recoveryStorage as createNativeRecoveryStorage } from '../../../solid/host/desktop/recovery'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  readWriters,
  createWorkspaceRecoveryStore,
  type WorkspaceRecoverySnapshot,
  type WorkspaceRecoveryStorage,
  type WorkspaceRecoveryStore
} from './workspaceRecovery'

const projectKey = 'browser:shared-project'

function snapshot(source?: string, updatedAt = 1): WorkspaceRecoverySnapshot {
  return {
    version: 1,
    projectKey,
    updatedAt,
    groups: [],
    focusedGroupId: 'main',
    tabs: [],
    documents: [],
    viewStates: {},
    drafts: source === undefined ? [] : [{ kind: 'text', path: 'a.ts', source, baseline: 'disk' }]
  }
}

/** Mirrors the atomic record update and owner locks used by IndexedDB/Web Locks. */
function memoryStorage() {
  const records = new Map<string, unknown>()
  const active = new Set<string>()
  let tail: Promise<unknown> = Promise.resolve()
  let failure: Error | null = null
  let beforeUpdate: (() => void) | null = null
  const storage: WorkspaceRecoveryStorage = {
    async read(key) {
      await tail
      return structuredClone(records.get(key))
    },
    update(key, change) {
      const operation = tail.then(() => {
        beforeUpdate?.()
        beforeUpdate = null
        const next = change(structuredClone(records.get(key)))
        if (failure) {
          const error = failure
          failure = null
          throw error
        }
        if (next !== undefined) records.set(key, structuredClone(next))
      })
      tail = operation.catch(() => undefined)
      return operation
    },
    async retainWriter(id) {
      expect(active.has(id)).toBe(false)
      active.add(id)
      return () => {
        active.delete(id)
      }
    },
    async claimWriter(id, claim) {
      if (active.has(id)) return false
      active.add(id)
      try {
        await claim()
        return true
      } finally {
        active.delete(id)
      }
    }
  }
  return {
    storage,
    records,
    active,
    failNext: () => {
      failure = new Error('Transaction failed')
    },
    beforeNextUpdate: (operation: () => void) => {
      beforeUpdate = operation
    }
  }
}

const stores: WorkspaceRecoveryStore[] = []
const owner = (storage: WorkspaceRecoveryStorage) => {
  const store = createWorkspaceRecoveryStore(storage)
  stores.push(store)
  return store
}
afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map(store => store.dispose?.()))
})

describe('workspace recovery storage ownership', () => {
  it('preserves another live window draft when a clean window checkpoints or discards', async () => {
    const { storage, active } = memoryStorage()
    const first = owner(storage)
    const second = owner(storage)
    expect(await first.load(projectKey)).toBeNull()
    expect(await second.load(projectKey)).toBeNull()
    expect(active.size).toBe(2)
    await first.save(snapshot('first window edit'))
    await second.save(snapshot(undefined, 2))
    expect((await owner(storage).load(projectKey))?.drafts).toEqual(
      snapshot('first window edit').drafts
    )
    await second.save(snapshot(undefined, 3))
    expect((await owner(storage).load(projectKey))?.drafts).toEqual(
      snapshot('first window edit').drafts
    )
  })

  it('keeps independent edits to the same path in oldest to newest order', async () => {
    const { storage } = memoryStorage()
    const first = owner(storage)
    const second = owner(storage)
    await Promise.all([first.load(projectKey), second.load(projectKey)])
    await Promise.all([
      first.save(snapshot('older edit', 1)),
      second.save(snapshot('newer edit', 2))
    ])
    const recovered = await owner(storage).load(projectKey)
    expect(recovered?.drafts).toEqual([
      ...snapshot('older edit').drafts,
      ...snapshot('newer edit').drafts
    ])
    expect(recovered?.updatedAt).toBe(2)
  })

  it('does not remove a live writer loaded by a window that later discards its recovered copy', async () => {
    const { storage } = memoryStorage()
    const first = owner(storage)
    await first.save(snapshot('live original'))
    const second = owner(storage)
    const loaded = await second.load(projectKey)
    await second.save({ ...loaded!, updatedAt: 2 })
    await second.save(snapshot(undefined, 3))
    expect((await owner(storage).load(projectKey))?.drafts).toEqual(
      snapshot('live original').drafts
    )
  })

  it('never claims a writer after load merely because that writer has since closed', async () => {
    const { storage } = memoryStorage()
    const first = owner(storage)
    await first.save(snapshot('live at load'))
    const second = owner(storage)
    expect((await second.load(projectKey))?.drafts).toEqual(snapshot('live at load').drafts)
    await first.dispose?.()
    await second.save(snapshot(undefined, 2))
    expect((await owner(storage).load(projectKey))?.drafts).toEqual(snapshot('live at load').drafts)
  })

  it('claims an orphan before replay so an explicit discard does not revive it on the next reload', async () => {
    const { storage, records } = memoryStorage()
    const crashed = owner(storage)
    await crashed.save(snapshot('crashed draft'))
    await crashed.dispose?.()
    const restored = owner(storage)
    expect((await restored.load(projectKey))?.drafts).toEqual(snapshot('crashed draft').drafts)
    expect((records.get(projectKey) as { writers: unknown[] }).writers).toHaveLength(1)
    await restored.save(snapshot(undefined, 2))
    await restored.dispose?.()
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([])
  })

  it('preserves a writer that advances between the initial read and the claim transaction', async () => {
    const { storage, records, beforeNextUpdate } = memoryStorage()
    const closed = owner(storage)
    await closed.save(snapshot('initial'))
    await closed.dispose?.()
    beforeNextUpdate(() => {
      const record = structuredClone(records.get(projectKey)) as {
        writers: Array<{ revision: string; snapshot: WorkspaceRecoverySnapshot }>
      }
      record.writers[0]!.revision = 'newer-revision'
      record.writers[0]!.snapshot = snapshot('advanced concurrently', 2)
      records.set(projectKey, record)
    })
    const reopening = owner(storage)
    expect((await reopening.load(projectKey))?.drafts).toEqual(
      snapshot('advanced concurrently').drafts
    )
    await reopening.save(snapshot(undefined, 3))
    expect((await owner(storage).load(projectKey))?.drafts).toEqual(
      snapshot('advanced concurrently').drafts
    )
  })

  it('migrates legacy snapshots and claims them before an explicit save or discard', async () => {
    const { storage, records } = memoryStorage()
    records.set(projectKey, snapshot('legacy draft'))
    const restored = owner(storage)
    expect(await restored.load(projectKey)).toEqual(snapshot('legacy draft'))
    expect(records.get(projectKey)).toMatchObject({
      version: 2,
      writers: [expect.objectContaining({ snapshot: snapshot('legacy draft') })]
    })
    await restored.save(snapshot(undefined, 2))
    await restored.dispose?.()
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([])
  })

  it('retains previous copies after a failed save or orphan claim', async () => {
    const { storage, records, failNext } = memoryStorage()
    const first = owner(storage)
    await first.save(snapshot('safe draft'))
    const previous = structuredClone(records.get(projectKey))
    failNext()
    await expect(first.save(snapshot(undefined, 2))).rejects.toThrow('Transaction failed')
    expect(records.get(projectKey)).toEqual(previous)
    await first.dispose?.()
    const restored = owner(storage)
    failNext()
    await expect(restored.load(projectKey)).rejects.toThrow('Transaction failed')
    expect(records.get(projectKey)).toEqual(previous)
    expect((await restored.load(projectKey))?.drafts).toEqual(snapshot('safe draft').drafts)
  })

  it('leaves unsupported records untouched when either reading or writing', async () => {
    const { storage, records } = memoryStorage()
    records.set(projectKey, { version: 99, projectKey, important: 'unrecognized future draft' })
    const store = owner(storage)
    await expect(store.load(projectKey)).rejects.toThrow('unsupported format')
    await expect(store.save(snapshot())).rejects.toThrow('unsupported format')
    expect(records.get(projectKey)).toEqual({
      version: 99,
      projectKey,
      important: 'unrecognized future draft'
    })
  })

  it('retains foreign copies when writer liveness is unavailable', async () => {
    const memory = memoryStorage()
    const storage = { read: memory.storage.read, update: memory.storage.update }
    const first = owner(storage)
    await first.save(snapshot('protected without locks'))
    const second = owner(storage)
    await second.load(projectKey)
    await second.save(snapshot(undefined, 2))
    expect((await owner(storage).load(projectKey))?.drafts).toEqual(
      snapshot('protected without locks').drafts
    )
  })

  it('refuses to publish an unprotected writer when acquiring its sentinel fails', async () => {
    const memory = memoryStorage()
    const store = owner({
      ...memory.storage,
      retainWriter: async () => {
        throw new Error('Owner lock unavailable')
      }
    })
    await expect(store.load(projectKey)).rejects.toThrow('Owner lock unavailable')
    await expect(store.save(snapshot('unprotected'))).rejects.toThrow('Owner lock unavailable')
    expect(memory.records.has(projectKey)).toBe(false)
  })

  it('takes its writer lock on creation, before any project is known', async () => {
    const { storage, active } = memoryStorage()
    owner(storage)
    await Promise.resolve()
    expect(active.size).toBe(1)
  })

  it('serves the next matching load from a prefetch and reads normally otherwise', async () => {
    const memory = memoryStorage()
    await owner(memory.storage).save(snapshot('saved'))
    const read = vi.spyOn(memory.storage, 'read')
    const store = owner(memory.storage)
    store.prefetch?.(projectKey)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    expect((await store.load(projectKey))?.drafts).toEqual(snapshot('saved').drafts)
    expect(read).toHaveBeenCalledTimes(1)
    // The prefetch is used once; later loads read the current record.
    await store.load(projectKey)
    expect(read).toHaveBeenCalledTimes(2)

    const other = owner(memory.storage)
    other.prefetch?.('browser:other-project')
    expect((await other.load(projectKey))?.drafts).toEqual(snapshot('saved').drafts)
    expect(read.mock.calls.map(([key]) => key).slice(-2)).toEqual([
      'browser:other-project',
      projectKey
    ])
  })

  it('releases its sentinel after queued writes finish and rejects new work after dispose', async () => {
    const { storage, active } = memoryStorage()
    const store = owner(storage)
    const saving = store.save(snapshot('last checkpoint'))
    const disposing = store.dispose?.()
    await saving
    await disposing
    expect(active.size).toBe(0)
    await expect(store.save(snapshot())).rejects.toThrow('storage is closed')
    expect((await owner(storage).load(projectKey))?.drafts).toEqual(
      snapshot('last checkpoint').drafts
    )
  })
})

describe('native recovery storage', () => {
  /** The shell's file per project key, as `recovery.rs` keeps them. */
  function nativeFiles() {
    const files = new Map<string, { revision: string; frame: Uint8Array }>()
    const locks = new Set<string>()
    let revision = 0
    const transport = {
      async lockRecoveryWriter(id: string, journal?: [string, string]) {
        if (journal && files.get(journal[0])?.revision !== journal[1]) return null
        if (locks.has(id)) return null
        locks.add(id)
        return async () => {
          locks.delete(id)
        }
      },
      readNativeWorkspaceRecovery: vi.fn(async (key: string) => files.get(key)),
      writeNativeWorkspaceRecovery: vi.fn(
        async (key: string, frame: Uint8Array, expected: string) => {
          if ((files.get(key)?.revision ?? 'absent') !== expected) return null
          const next = String(++revision)
          files.set(key, { revision: next, frame: frame.slice() })
          return next
        }
      )
    }
    return { files, transport }
  }

  it('stores the text of an open file as a string', async () => {
    const native = nativeFiles()
    const store = createWorkspaceRecoveryStore(
      createNativeRecoveryStorage(memoryStorage().storage, readWriters, native.transport)
    )
    const source = new SourceText(Text.of('one\ntwo'), '\r\n')
    await store.save({ ...snapshot(), drafts: [{ kind: 'text', path: 'a.ts', source }] })
    expect((await store.load(projectKey))?.drafts).toEqual([
      { kind: 'text', path: 'a.ts', source: 'one\r\ntwo' }
    ])
  })

  it('restores a closed writer without republishing drafts until the next save', async () => {
    const native = nativeFiles()
    const open = () =>
      createWorkspaceRecoveryStore(
        createNativeRecoveryStorage(memoryStorage().storage, readWriters, native.transport)
      )
    const old = open()
    await old.save(snapshot('original'))
    await old.dispose?.()
    native.transport.writeNativeWorkspaceRecovery.mockClear()
    native.transport.readNativeWorkspaceRecovery.mockClear()
    const restored = open()
    expect((await restored.load(projectKey))?.drafts).toMatchObject([{ source: 'original' }])
    expect(native.transport.readNativeWorkspaceRecovery).toHaveBeenCalledOnce()
    expect(native.transport.writeNativeWorkspaceRecovery).not.toHaveBeenCalled()
    const concurrent = open()
    await concurrent.load(projectKey)
    await concurrent.save(snapshot('other'))
    await restored.save(snapshot('edited'))
    expect((await restored.load(projectKey))?.drafts).toMatchObject([
      { source: 'other' },
      { source: 'edited' }
    ])
    await Promise.all([restored.dispose?.(), concurrent.dispose?.()])
  })

  it('releases an adopted journal on close even without a checkpoint', async () => {
    const native = nativeFiles()
    const open = () =>
      createWorkspaceRecoveryStore(
        createNativeRecoveryStorage(memoryStorage().storage, readWriters, native.transport)
      )
    const original = open()
    await original.save(snapshot('original'))
    await original.dispose?.()
    const restored = open()
    await restored.load(projectKey)
    await restored.dispose?.()
    const next = open()
    await next.load(projectKey)
    await next.save(snapshot())
    expect((await next.load(projectKey))?.drafts).toEqual([])
  })

  it('retries a failed legacy read without publishing an empty journal', async () => {
    const native = nativeFiles()
    const legacy = memoryStorage()
    await createWorkspaceRecoveryStore(legacy.storage).save(snapshot('keep this'))
    vi.spyOn(legacy.storage, 'read').mockRejectedValueOnce(new Error('blocked'))
    const storage = createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
    const store = createWorkspaceRecoveryStore(storage)
    await expect(store.load(projectKey)).rejects.toThrow('blocked')
    expect(native.files.size).toBe(0)
    expect((await store.load(projectKey))?.drafts).toMatchObject([{ source: 'keep this' }])
  })

  it('retries a failed migration write and preserves the IndexedDB backup', async () => {
    const native = nativeFiles()
    const legacy = memoryStorage()
    await createWorkspaceRecoveryStore(legacy.storage).save(snapshot('recover me'))
    const storage = createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
    native.transport.writeNativeWorkspaceRecovery.mockRejectedValueOnce(new Error('disk full'))
    await expect(storage.read(projectKey)).rejects.toThrow('disk full')
    expect(native.files.size).toBe(0)
    expect(await storage.read(projectKey)).toEqual(legacy.records.get(projectKey))
    expect(legacy.records.has(projectKey)).toBe(true)
  })

  it('skips redundant reads between checkpoints but merges intervening writes', async () => {
    const native = nativeFiles()
    const open = () =>
      createWorkspaceRecoveryStore(
        createNativeRecoveryStorage(memoryStorage().storage, readWriters, native.transport)
      )
    const a = open(),
      b = open()
    await a.save(snapshot('one'))
    native.transport.readNativeWorkspaceRecovery.mockClear()
    await a.save(snapshot('two'))
    expect(native.transport.readNativeWorkspaceRecovery).not.toHaveBeenCalled()
    await b.save(snapshot('other'))
    await a.save(snapshot('three'))
    expect((await a.load(projectKey))?.drafts).toMatchObject([
      { source: 'other' },
      { source: 'three' }
    ])
  })

  it('retries a checkpoint after a different writer commits first', async () => {
    const native = nativeFiles()
    const legacy = memoryStorage()
    const storage = () => createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
    const a = storage()
    await a.read(projectKey)
    const b = createWorkspaceRecoveryStore(storage())
    await b.save(snapshot('second writer'))
    const calls = native.transport.writeNativeWorkspaceRecovery.mock.calls.length
    await createWorkspaceRecoveryStore(a).save(snapshot('first writer'))
    expect(native.transport.writeNativeWorkspaceRecovery.mock.calls.length - calls).toBe(2)
    expect((await b.load(projectKey))?.drafts).toMatchObject([
      { source: 'second writer' },
      { source: 'first writer' }
    ])
  })

  it('leaves invalid legacy records untouched', async () => {
    const native = nativeFiles()
    const legacy = memoryStorage()
    legacy.records.set(projectKey, { version: 99 })
    const storage = createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
    await expect(storage.read(projectKey)).rejects.toThrow('unsupported format')
    expect(native.files.size).toBe(0)
  })

  it('preserves both live writers across concurrent migration, save and discard', async () => {
    const native = nativeFiles()
    const legacy = memoryStorage()
    const open = () =>
      createWorkspaceRecoveryStore(
        createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
      )
    const a = open(),
      b = open()
    await Promise.all([a.save(snapshot('a')), b.save(snapshot('b'))])
    expect((await a.load(projectKey))?.drafts).toHaveLength(2)
    await a.save(snapshot())
    expect((await b.load(projectKey))?.drafts).toMatchObject([{ source: 'b' }])
    await Promise.all([a.dispose?.(), b.dispose?.()])
    expect((await open().load(projectKey))?.drafts).toMatchObject([{ source: 'b' }])
  })

  it('keeps journals in the shell and restores binary drafts across launches', async () => {
    const native = nativeFiles()
    const legacy = memoryStorage()
    const bytes = new Uint8Array([1, 2, 3, 250])
    const saved: WorkspaceRecoverySnapshot = {
      ...snapshot('draft'),
      drafts: [
        { kind: 'text', path: 'a.ts', source: 'draft', baseline: 'disk' },
        { kind: 'binary', path: 'texture.png', bytes, baseline: null }
      ]
    }
    const first = createWorkspaceRecoveryStore(
      createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
    )
    await first.save(saved)
    await first.dispose?.()

    // The next launch is a new writer; it adopts the copy the closed one left.
    const next = createWorkspaceRecoveryStore(
      createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
    )
    const loaded = await next.load(projectKey)
    expect(loaded?.drafts).toHaveLength(2)
    const binary = loaded?.drafts.find(draft => draft.kind === 'binary')
    expect(binary?.kind === 'binary' && [...binary.bytes]).toEqual([...bytes])
    expect(legacy.records.size).toBe(0)
  })

  it('moves an IndexedDB journal over once and then never reads IndexedDB again', async () => {
    const native = nativeFiles()
    const legacy = memoryStorage()
    await createWorkspaceRecoveryStore(legacy.storage).save(snapshot('from indexeddb'))
    const read = vi.spyOn(legacy.storage, 'read')

    const storage = createNativeRecoveryStorage(legacy.storage, readWriters, native.transport)
    const loaded = await createWorkspaceRecoveryStore(storage).load(projectKey)
    expect(loaded?.drafts).toMatchObject([{ source: 'from indexeddb' }])
    expect(read).toHaveBeenCalledOnce()
    expect(native.files.has(projectKey)).toBe(true)

    // A project without any journal is remembered as empty, not looked up again.
    await storage.read('native:/elsewhere')
    await storage.read('native:/elsewhere')
    expect(read).toHaveBeenCalledTimes(2)
    await createWorkspaceRecoveryStore(storage).load(projectKey)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('refuses values a frame would bring back changed', async () => {
    const native = nativeFiles()
    const storage = createNativeRecoveryStorage(
      memoryStorage().storage,
      readWriters,
      native.transport
    )
    const store = createWorkspaceRecoveryStore(storage)
    const unsafe = {
      ...snapshot(),
      drafts: [
        { kind: 'session' as const, path: 'w', type: 'x', value: { cells: new Map([[1, 2]]) } }
      ]
    }
    await expect(store.save(unsafe)).rejects.toThrow(/cannot store Map at record/)
    await expect(
      store.save({
        ...snapshot(),
        drafts: [{ kind: 'session' as const, path: 'w', type: 'x', value: new Float32Array([1]) }]
      })
    ).rejects.toThrow(/Float32Array/)
  })
})
