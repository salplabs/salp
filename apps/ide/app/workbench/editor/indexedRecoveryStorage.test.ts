import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Text, type LineEnding } from '@salplabs/pegea/document'
import {
  createWorkspaceRecoveryStore,
  type CapturedDraft,
  type CapturedSnapshot
} from './workspaceRecovery'
import { createIndexedRecoveryStorage } from './indexedRecoveryStorage'
import { SourceText } from './sourceText'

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

function snapshot(drafts: CapturedDraft[], updatedAt = 1): CapturedSnapshot {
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

  it('looks for previous texts only among drafts of the same path', async () => {
    const store = open()
    const drafts = Array.from({ length: 32 }, (_, i) => ({
      kind: 'text' as const,
      path: `${i}.ts`,
      source: long('a'),
      baseline: long('b')
    }))
    await store.save(snapshot(drafts))
    database.asked()
    const find = vi.spyOn(Array.prototype, 'find')
    try {
      await store.save(snapshot(drafts.toReversed(), 2))
      const scans = find.mock.contexts.filter(Array.isArray).filter(rows => rows[0]?.pieces)
      expect(scans.every(rows => rows.length <= 2)).toBe(true)
    } finally {
      find.mockRestore()
    }
    expect(database.asked()).toEqual(['get workspaces', 'put workspaces'])
  })

  it('writes only the pieces of a large text that an edit touches', async () => {
    const store = open()
    const save = (source: SourceText) =>
      store.save(snapshot([{ kind: 'text', path: 'a.json', source, baseline: null }]))
    const line = '{ "a": 1 }\n'
    let now = new SourceText(Text.of(line.repeat(100_000)), '\r\n')
    await save(now)
    const pieces = contents().length
    expect(pieces).toBe(Math.ceil((line.length * 100_000) / (1 << 17)))
    const length = contents().reduce<number>((sum, piece) => sum + (piece as string).length, 0)
    expect(length).toBe((line.length + 1) * 100_000)

    // Typing on at one place and at the end must not leave more and more pieces behind.
    for (const at of [500_000, 500_001, 500_002, Infinity, Infinity]) {
      const { text } = now
      const from = Math.min(at, text.length)
      now = new SourceText(text.replace(from, from, text.create('x')), '\r\n')
      const join = vi.spyOn(now, 'toString')
      database.asked()
      await save(now)
      expect(join).not.toHaveBeenCalled()
      expect(database.asked()).toEqual(['get workspaces', 'put contents', 'put workspaces'])
      expect(contents()).toHaveLength(pieces)
    }
    expect((await store.load(projectKey))?.drafts).toEqual([
      { kind: 'text', path: 'a.json', source: now.toString(), baseline: null }
    ])
  })

  it.each<LineEnding>(['\n', '\r\n'])('restores what any edits with %j left', async ending => {
    const store = open()
    let seed = 7
    const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit
    let text = Text.of('some words\n'.repeat(60_000))
    const versions = [text]
    for (let step = 0; step < 60; step++) {
      const from = random(text.length + 1)
      const to = Math.min(text.length, from + random(random(4) ? 20 : 400_000))
      const insert = ['', 'x', '\n', '😀', 'long\n'.repeat(random(60_000))][random(5)]!
      text = random(8)
        ? text.replace(from, to, text.create(insert))
        : versions[random(versions.length)]!
      if (!random(6)) versions.push(text)
      if (random(3)) continue
      const source = new SourceText(text, ending)
      await store.save(snapshot([{ kind: 'text', path: 'a.ts', source }]))
      const [draft] = (await store.load(projectKey))!.drafts
      expect(draft?.kind === 'text' && draft.source === source.toString()).toBe(true)
    }
  })

  it('hands the drafts of a closed window to the next one', async () => {
    const drafts: CapturedDraft[] = [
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

  it('reads texts that were stored in one piece', async () => {
    const store = open()
    const draft = { kind: 'text' as const, path: 'a.ts', source: long('a') }
    await store.save(snapshot([draft]))
    const record = database.stores.get('workspaces')!.get(projectKey) as {
      writers: { snapshot: { drafts: { contents: { source: unknown } }[] } }[]
    }
    const { contents: held } = record.writers[0]!.snapshot.drafts[0]!
    held.source = (held.source as string[])[0]
    expect((await store.load(projectKey))?.drafts).toEqual([draft])
  })

  it('refuses a draft whose text is missing and keeps the record', async () => {
    const store = open()
    await store.save(snapshot([{ kind: 'text', path: 'a.ts', source: long('a') }]))
    database.stores.get('contents')!.clear()
    await expect(store.load(projectKey)).rejects.toThrow('incomplete')
    expect(database.stores.get('workspaces')!.size).toBe(1)
  })
})
