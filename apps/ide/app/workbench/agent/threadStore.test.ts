import { memoryStorage as legacyStorage } from '../../../test/memoryStorage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBrowserThreadStore,
  createMemoryThreadStore,
  createThreadPersistence,
  type ThreadStore
} from './threadStore'
import { createAgentThread, type AgentThread } from './threads'

function thread(id: string, updatedAt = 1, text = 'hi'): AgentThread {
  return {
    ...createAgentThread({ id, provider: 'claude', model: 'sonnet', effort: 'medium' }),
    title: id,
    updatedAt,
    messages: [{ id: 'm', role: 'user', text, createdAt: 1 }]
  }
}

/** Just enough IndexedDB for one store: ordered keys, cursors, and all-or-nothing transactions. */
function fakeIndexedDb() {
  const records = new Map<string, unknown>()
  const state = { fail: null as Error | null }
  function transaction() {
    const staged = new Map(records)
    const tx = { error: null as Error | null } as unknown as IDBTransaction
    let waiting = 0
    const later = (run: () => void) => {
      waiting += 1
      setTimeout(() => {
        run()
        waiting -= 1
        if (waiting) return
        if (state.fail) {
          Object.assign(tx, { error: state.fail })
          tx.onabort?.(new Event('abort'))
          return
        }
        records.clear()
        for (const [key, value] of staged) records.set(key, value)
        tx.oncomplete?.(new Event('complete'))
      })
    }
    const store = {
      get(key: string) {
        const request = {} as IDBRequest<unknown>
        later(() => {
          Object.assign(request, { result: structuredClone(staged.get(key)) })
          request.onsuccess?.(new Event('success'))
        })
        return request
      },
      put(value: unknown, key: string) {
        later(() => staged.set(key, structuredClone(value)))
      },
      delete(key: string) {
        later(() => staged.delete(key))
      },
      openCursor(range: { lower: string; upper: string }) {
        const request = { result: null } as unknown as IDBRequest<IDBCursorWithValue | null>
        const keys = [...staged.keys()].filter(key => key >= range.lower && key <= range.upper)
        const step = (index: number) =>
          later(() => {
            const key = keys[index]
            const result =
              key === undefined
                ? null
                : {
                    key,
                    value: structuredClone(staged.get(key)),
                    continue: () => step(index + 1)
                  }
            Object.assign(request, { result })
            request.onsuccess?.(new Event('success'))
          })
        step(0)
        return request
      }
    }
    return Object.assign(tx, { objectStore: () => store })
  }
  const factory = {
    open() {
      const request = {
        result: { transaction, close() {} }
      } as unknown as IDBOpenDBRequest
      queueMicrotask(() => request.onsuccess?.(new Event('success')))
      return request
    }
  }
  return { factory, records, state }
}

describe('browser thread store', () => {
  let database: ReturnType<typeof fakeIndexedDb>
  beforeEach(() => {
    database = fakeIndexedDb()
    vi.stubGlobal('indexedDB', database.factory)
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: string, upper: string) => ({ lower, upper })
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('keeps one record per thread and never mixes projects', async () => {
    const store = createBrowserThreadStore(null)
    await store.write('pack', [thread('a'), thread('b')], [])
    await store.write('pack-2', [thread('c')], [])
    await store.write('pack', [thread('b', 2, 'edited')], ['a'])
    expect(database.records.size).toBe(2)
    expect(await store.load('pack')).toMatchObject([{ id: 'b', messages: [{ text: 'edited' }] }])
    expect((await store.load('pack-2')).map(entry => entry.id)).toEqual(['c'])
  })

  it('checks recovered writes and deletions against the same transaction', async () => {
    const store = createBrowserThreadStore(null)
    const settled = vi.fn()
    const persistence = createThreadPersistence(store, settled)
    await store.write('pack', [thread('a'), thread('b'), thread('c')], [])
    const original = await persistence.load('pack')
    database.state.fail = new Error('Disk full')
    const edits = original
      .filter(entry => entry.id !== 'b')
      .map(entry => ({ ...entry, title: 'Edited' }))
    persistence.save('pack', edits)
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith('pack', database.state.fail))
    database.state.fail = null
    await store.write('pack', [thread('a', 2, 'new'), thread('b', 2, 'new')], [])
    persistence.save('pack', edits)
    await vi.waitFor(() => expect(settled).toHaveBeenLastCalledWith('pack', null))
    expect(await store.load('pack')).toMatchObject([
      { id: 'a', messages: [{ text: 'new' }] },
      { id: 'b', messages: [{ text: 'new' }] },
      { id: 'c', title: 'Edited' }
    ])
  })

  it('moves threads out of localStorage once, keeping newer records', async () => {
    const key = 'salp-ide-agent:pack'
    const legacy = legacyStorage({
      [key]: JSON.stringify([thread('old'), thread('both', 1, 'stale')]),
      'salp-ide-agent:other': '[]'
    })
    const store = createBrowserThreadStore(legacy)
    await store.write('pack', [thread('both', 2, 'newer')], [])

    database.state.fail = new Error('Disk full')
    await expect(store.load('pack')).rejects.toThrow('Disk full')
    expect(legacy.values.has(key)).toBe(true)

    database.state.fail = null
    const loaded = await store.load('pack')
    expect(loaded.map(entry => entry.id).sort()).toEqual(['both', 'old'])
    expect(loaded.find(entry => entry.id === 'both')!.messages[0]!.text).toBe('newer')
    expect([...legacy.values.keys()]).toEqual(['salp-ide-agent:other'])
    expect(await store.load('pack')).toHaveLength(2)
  })

  it('still reads earlier threads when there is no database to move them to', async () => {
    vi.stubGlobal('indexedDB', undefined)
    const legacy = legacyStorage({ 'salp-ide-agent:pack': JSON.stringify([thread('old')]) })
    const store = createBrowserThreadStore(legacy)
    await store.write('pack', [thread('new')], [])
    expect((await store.load('pack')).map(entry => entry.id)).toEqual(['old'])
    expect(legacy.values.size).toBe(1)
  })
})

describe('thread persistence', () => {
  function recording() {
    const memory = createMemoryThreadStore()
    const writes: { changed: string[]; removed: string[] }[] = []
    const store: ThreadStore = {
      load: memory.load,
      write: vi.fn<ThreadStore['write']>(async (key, changed, removed) => {
        writes.push({ changed: changed.map(entry => entry.id), removed: [...removed] })
        await memory.write(key, changed, removed)
      })
    }
    return { memory, store, writes }
  }

  it('writes only changed threads and shares one write between quick saves', async () => {
    const { memory, store, writes } = recording()
    await memory.write('pack', [thread('a'), thread('b')], [])
    const persistence = createThreadPersistence(store, () => {})
    const [a, b] = await persistence.load('pack')
    persistence.save('pack', [a!, b!])
    persistence.save('pack', [{ ...a!, title: 'first' }, b!])
    persistence.save('pack', [{ ...a!, title: 'second' }, b!])
    await persistence.load('pack')
    expect(writes).toEqual([{ changed: [a!.id], removed: [] }])
    expect(memory.projects.get('pack')!.get(a!.id)!.title).toBe('second')
  })

  it('removes only threads it knows', async () => {
    const { memory, store } = recording()
    await memory.write('pack', [thread('stored')], [])
    const persistence = createThreadPersistence(store, () => {})
    // Saved before the stored threads were ever loaded.
    persistence.save('pack', [thread('new')])
    expect((await persistence.load('pack')).map(entry => entry.id).sort()).toEqual([
      'new',
      'stored'
    ])
    // Another window adds one meanwhile.
    await memory.write('pack', [thread('elsewhere')], [])
    persistence.save('pack', [])
    expect((await persistence.load('pack')).map(entry => entry.id)).toEqual(['elsewhere'])
  })

  it('keeps stored threads when the project closes before they are loaded', async () => {
    const { memory, store } = recording()
    await memory.write('pack', [thread('stored')], [])
    const persistence = createThreadPersistence(store, () => {})
    const loading = persistence.load('pack')
    persistence.save('pack', [], false)
    await loading
    const [stored] = await persistence.load('pack')
    expect(stored!.id).toBe('stored')
    // Opened again before the last save ran.
    persistence.save('pack', [{ ...stored!, title: 'renamed' }])
    persistence.save('pack', [thread('new')], false)
    expect((await persistence.load('pack')).map(entry => entry.title).sort()).toEqual([
      'new',
      'renamed'
    ])
  })

  it('keeps a thread started before loading when the project is reopened', async () => {
    const { store } = recording()
    const persistence = createThreadPersistence(store, () => {})
    void persistence.load('pack')
    persistence.save('pack', [thread('first')], false)
    // Closed and opened again before that save ran.
    persistence.save('pack', [], false)
    persistence.save('pack', [thread('second')], false)
    const kept = await persistence.load('pack')
    expect(kept.map(entry => entry.id).sort()).toEqual(['first', 'second'])
  })

  it('deletes threads before the stored ones are loaded', async () => {
    const { memory, store } = recording()
    await memory.write('pack', [thread('stored')], [])
    const persistence = createThreadPersistence(store, () => {})
    const early = thread('early')
    persistence.save('pack', [early], false)
    await vi.waitFor(() => expect(memory.projects.get('pack')!.has('early')).toBe(true))
    // Deleted while a load is reading the record.
    const loading = persistence.load('pack')
    persistence.remove('pack', ['early'])
    persistence.save('pack', [], false)
    expect((await loading).map(entry => entry.id)).toEqual(['stored'])
    expect((await persistence.load('pack')).map(entry => entry.id)).toEqual(['stored'])
    expect([...memory.projects.get('pack')!.keys()]).toEqual(['stored'])
    // Undo brings it back.
    persistence.save('pack', [early], false)
    expect(await persistence.load('pack')).toHaveLength(2)
  })

  it('forgets a failed save once its thread is deleted', async () => {
    const { store } = recording()
    vi.mocked(store.write).mockRejectedValueOnce(new Error('Disk full'))
    const settled = vi.fn()
    const persistence = createThreadPersistence(store, settled)
    persistence.save('pack', [thread('a')])
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith('pack', new Error('Disk full')))
    persistence.save('pack', [])
    await vi.waitFor(() => expect(settled).toHaveBeenLastCalledWith('pack', null))
  })

  it('keeps the 120 most recent threads', async () => {
    const { store } = recording()
    const persistence = createThreadPersistence(store, () => {})
    persistence.save(
      'pack',
      Array.from({ length: 122 }, (_, index) => thread(`t${index}`, index))
    )
    const kept = await persistence.load('pack')
    expect(kept).toHaveLength(120)
    expect(kept[0]!.id).toBe('t121')
    expect(kept.at(-1)!.id).toBe('t2')
  })

  it('keeps pinned and snoozed threads before newer ones', async () => {
    const { store } = recording()
    const persistence = createThreadPersistence(store, () => {})
    const threads = Array.from({ length: 122 }, (_, index) => thread(`t${index}`, index))
    threads[0] = { ...threads[0]!, pinnedAt: 1 }
    threads[1] = { ...threads[1]!, snooze: { at: 1, until: null } }
    persistence.save('pack', threads)
    const kept = (await persistence.load('pack')).map(entry => entry.id)
    expect(kept).toHaveLength(120)
    expect(kept.slice(-3)).toEqual(['t4', 't1', 't0'])
  })

  it('reports a failed save and retries its threads with the next one', async () => {
    const { memory, store } = recording()
    vi.mocked(store.write).mockRejectedValueOnce(new Error('Disk full'))
    const settled = vi.fn()
    const persistence = createThreadPersistence(store, settled)
    const threads = [thread('a')]
    persistence.save('pack', threads)
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith('pack', new Error('Disk full')))
    persistence.save('pack', threads)
    await vi.waitFor(() => expect(settled).toHaveBeenLastCalledWith('pack', null))
    expect(memory.projects.get('pack')!.has('a')).toBe(true)
  })
})
