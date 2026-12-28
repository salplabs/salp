import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceRecoveryStore, type WorkspaceRecoverySnapshot } from './workspaceRecovery'
import { createIndexedRecoveryStorage } from './indexedRecoveryStorage'

const projectKey = 'browser:project'
const long = (letter: string) => letter.repeat(5000)

/** Just enough IndexedDB for two stores: cloned values and all-or-nothing transactions. */
function fakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>()
  const log: string[] = []
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => void stores.set(name, new Map()),
    transaction: () => {
      const staged = new Map([...stores].map(([name, rows]) => [name, new Map(rows)]))
      const transaction: Record<string, unknown> & {
        oncomplete?: () => void
        onabort?: () => void
      } = { error: null }
      let waiting = 0
      let isAborted = false
      const request = (run: () => unknown) => {
        const pending: { result?: unknown; onsuccess?: () => void } = {}
        waiting++
        setTimeout(() => {
          if (isAborted) return
          pending.result = run()
          pending.onsuccess?.()
          // The callbacks of promises may ask for more before the transaction ends.
          setTimeout(() => {
            if (--waiting || isAborted) return
            for (const [name, rows] of staged) stores.set(name, rows)
            transaction.oncomplete?.()
          })
        })
        return pending
      }
      return Object.assign(transaction, {
        abort: () => {
          isAborted = true
          transaction.onabort?.()
        },
        objectStore: (name: string) => ({
          get: (key: string) => {
            log.push(`get ${name}`)
            return request(() => structuredClone(staged.get(name)!.get(key)))
          },
          put: (value: { projectKey: string }, key = value.projectKey) => {
            const copy = structuredClone(value)
            log.push(`put ${name}`)
            return request(() => staged.get(name)!.set(key, copy))
          },
          delete: (key: string) => request(() => staged.get(name)!.delete(key))
        })
      })
    }
  }
  return {
    stores,
    /** What was asked since the last call. */
    asked: () => log.splice(0),
    open: () => {
      const opening: { result: typeof db; onupgradeneeded?: () => void; onsuccess?: () => void } = {
        result: db
      }
      queueMicrotask(() => {
        opening.onupgradeneeded?.()
        opening.onsuccess?.()
      })
      return opening
    }
  }
}

function snapshot(
  drafts: WorkspaceRecoverySnapshot['drafts'],
  updatedAt = 1
): WorkspaceRecoverySnapshot {
  return {
    version: 1,
    projectKey,
    updatedAt,
    groups: [],
    focusedGroupId: 'main',
    tabs: [],
    documents: [],
    viewStates: {},
    drafts
  }
}

describe('indexed recovery storage', () => {
  let database: ReturnType<typeof fakeIndexedDb>
  const locks = new Set<string>()
  const open = () => createWorkspaceRecoveryStore(createIndexedRecoveryStorage())
  const contents = () => [...database.stores.get('contents')!.values()]

  beforeEach(() => {
    database = fakeIndexedDb()
    locks.clear()
    vi.stubGlobal('indexedDB', database)
    vi.stubGlobal('navigator', {
      locks: {
        async request(name: string, ...rest: unknown[]) {
          const work = rest.at(-1) as (lock: unknown) => Promise<unknown>
          if (locks.has(name)) return await work(null)
          locks.add(name)
          try {
            return await work({ name })
          } finally {
            locks.delete(name)
          }
        }
      }
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('neither reads nor writes the text of drafts that have not changed', async () => {
    const store = open()
    const draft = (source: string) => ({
      kind: 'text' as const,
      path: 'a.json',
      source,
      baseline: long('d')
    })
    await store.save(snapshot([draft(long('a'))]))
    database.asked()

    await store.save(snapshot([draft(long('a'))], 2))
    expect(database.asked()).toEqual(['get workspaces', 'put workspaces'])

    await store.save(snapshot([draft(long('b'))], 3))
    expect(database.asked()).toEqual(['get workspaces', 'put contents', 'put workspaces'])
    expect(contents()).toEqual([long('d'), long('b')])
    expect((await store.load(projectKey))?.drafts).toEqual([draft(long('b'))])

    await store.save(snapshot([], 4))
    expect(contents()).toEqual([])
  })

  it('hands the drafts of a closed window to the next one', async () => {
    const drafts: WorkspaceRecoverySnapshot['drafts'] = [
      { kind: 'text', path: 'small.ts', source: 'short', baseline: null },
      { kind: 'text', path: 'new.ts', source: long('n') },
      { kind: 'binary', path: 'a.png', bytes: new Uint8Array(3000).fill(7), baseline: null },
      { kind: 'session', path: 'w', type: 'x', value: { cells: [1, 2] } }
    ]
    const first = open()
    await first.save(snapshot(drafts))
    await first.dispose?.()

    const second = open()
    expect((await second.load(projectKey))?.drafts).toEqual(drafts)
    await second.save(snapshot([drafts[1]!], 2))
    expect(contents()).toEqual([long('n')])
    expect((await second.load(projectKey))?.drafts).toEqual([drafts[1]])
  })

  it('keeps the drafts of another window without reading them', async () => {
    const mine = { kind: 'text' as const, path: 'a.ts', source: long('a') }
    const other = { kind: 'text' as const, path: 'b.ts', source: long('b') }
    const [first, second] = [open(), open()]
    await first.save(snapshot([mine]))
    database.asked()
    await second.save(snapshot([other], 2))
    expect(database.asked()).toEqual(['get workspaces', 'put contents', 'put workspaces'])
    await second.save(snapshot([], 3))
    expect((await second.load(projectKey))?.drafts).toEqual([mine])
  })

  it('reads records that still hold their drafts', async () => {
    const draft = { kind: 'text' as const, path: 'a.ts', source: long('a') }
    database.stores.set(
      'workspaces',
      new Map([
        [
          projectKey,
          {
            version: 2,
            projectKey,
            writers: [{ writerId: 'old', revision: 'r', snapshot: snapshot([draft]) }]
          }
        ]
      ])
    )
    expect((await open().load(projectKey))?.drafts).toEqual([draft])
  })

  it('refuses a draft whose text is missing and keeps the record', async () => {
    const store = open()
    await store.save(snapshot([{ kind: 'text', path: 'a.ts', source: long('a') }]))
    database.stores.get('contents')!.clear()
    await expect(store.load(projectKey)).rejects.toThrow('incomplete')
    expect(database.stores.get('workspaces')!.size).toBe(1)
  })
})
