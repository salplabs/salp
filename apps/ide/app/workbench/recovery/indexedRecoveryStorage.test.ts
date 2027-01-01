import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Text, type LineEnding } from '@salplabs/pegea/document'
import {
  createWorkspaceRecoveryStore,
  type CapturedDraft,
  type RecoveryChange,
  type RecoveryLayout
} from './workspaceRecovery'
import { createIndexedRecoveryStorage } from './indexedRecoveryStorage'
import { SourceText } from '~/workbench/editor/sourceText'

const projectKey = 'browser:project'
const long = (letter: string) => letter.repeat(5000)

/** The order of keys: numbers, then strings, then arrays. */
function compareKeys(left: unknown, right: unknown): number {
  if (Array.isArray(left) && Array.isArray(right)) {
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      const order = compareKeys(left[i], right[i])
      if (order) return order
    }
    return left.length - right.length
  }
  const rank = (key: unknown) => ['number', 'string', 'object'].indexOf(typeof key)
  if (rank(left) !== rank(right)) return rank(left) - rank(right)
  return (left as string) < (right as string) ? -1 : left === right ? 0 : 1
}
type Row = { key: unknown[]; value: unknown }
type Range = { lower: unknown[]; upper: unknown[] }

/** Just enough IndexedDB for one store: cloned values and all-or-nothing transactions. */
function fakeIndexedDb() {
  const stores = new Map<string, Map<string, Row>>()
  const log: string[] = []
  let version = 0
  const db = {
    get objectStoreNames() {
      return [...stores.keys()]
    },
    deleteObjectStore: (name: string) => stores.delete(name),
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
        objectStore: (name: string) => {
          const rows = staged.get(name)!
          const within = ({ lower, upper }: Range) =>
            [...rows.values()]
              .filter(({ key }) => compareKeys(lower, key) <= 0 && compareKeys(key, upper) <= 0)
              .toSorted((left, right) => compareKeys(left.key, right.key))
          return {
            getKey: (key: unknown[]) => {
              log.push(`find ${key[2]}`)
              return request(() => rows.get(JSON.stringify(key))?.key)
            },
            get: (key: unknown[]) => {
              log.push(`get ${key[2]}`)
              return request(() => structuredClone(rows.get(JSON.stringify(key))))
            },
            getAll: (range: Range) => {
              log.push('get all')
              return request(() => structuredClone(within(range)))
            },
            put: (row: Row) => {
              const copy = structuredClone(row)
              log.push(`put ${row.key[2]}`)
              return request(() => rows.set(JSON.stringify(row.key), copy))
            },
            delete: (target: unknown[] | Range) =>
              request(() => {
                const keys = Array.isArray(target) ? [target] : within(target).map(row => row.key)
                for (const key of keys) rows.delete(JSON.stringify(key))
              })
          }
        }
      })
    }
  }
  return {
    stores,
    /** What was asked since the last call. */
    asked: () => log.splice(0),
    open: (_name: string, requested: number) => {
      const opening: { result: typeof db; onupgradeneeded?: () => void; onsuccess?: () => void } = {
        result: db
      }
      queueMicrotask(() => {
        if (requested > version) {
          version = requested
          opening.onupgradeneeded?.()
        }
        opening.onsuccess?.()
      })
      return opening
    }
  }
}

const layout: RecoveryLayout = {
  groups: [],
  tabGroups: [],
  focusedGroupId: 'main',
  tabs: [],
  documents: []
}
/** The drafts of a window by their path, or `null` for one that is gone. */
function change(drafts: (CapturedDraft | { path: string; gone: true })[]): RecoveryChange {
  return {
    viewStates: new Map(),
    drafts: new Map(drafts.map(draft => [draft.path, 'gone' in draft ? null : draft]))
  }
}
const everything = (drafts: CapturedDraft[]) => ({ ...change(drafts), layout })
/** What a save of one changed draft asks for, apart from its contents. */
const DRAFT = ['find head', 'put head', 'put draft']

describe('indexed recovery storage', () => {
  let database: ReturnType<typeof fakeIndexedDb>
  const locks = new Set<string>()
  const open = () => createWorkspaceRecoveryStore(createIndexedRecoveryStorage())
  const rows = (part: string) =>
    [...database.stores.get('parts')!.values()].filter(({ key }) => key[2] === part)
  const contents = () => rows('content').map(({ value }) => value)

  beforeEach(() => {
    database = fakeIndexedDb()
    locks.clear()
    vi.stubGlobal('indexedDB', database)
    vi.stubGlobal('IDBKeyRange', {
      bound: (lower: unknown[], upper: unknown[]) => ({ lower, upper })
    })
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

  it('writes only the drafts that changed, and only their changed contents', async () => {
    const store = open()
    const draft = (source: string, path = 'a.json') => ({
      kind: 'text' as const,
      path,
      source,
      baseline: long('d')
    })
    const other = draft(long('o'), 'b.json')
    await store.save(projectKey, everything([draft(long('a')), other]), true)
    database.asked()

    await store.save(projectKey, change([]), false)
    expect(database.asked()).toEqual(['find head', 'put head'])

    await store.save(projectKey, change([draft(long('a'))]), false)
    expect(database.asked()).toEqual(DRAFT)

    await store.save(projectKey, change([draft(long('b'))]), false)
    expect(database.asked()).toEqual(['find head', 'put head', 'put content', 'put draft'])
    expect(contents().toSorted()).toEqual([long('b'), long('d'), long('d'), long('o')])
    expect((await store.load(projectKey))?.drafts).toEqual([draft(long('b')), other])

    await store.save(projectKey, change([{ path: 'a.json', gone: true }]), false)
    expect(contents().toSorted()).toEqual([long('d'), long('o')])
    expect((await store.load(projectKey))?.drafts).toEqual([other])
  })

  it('stores the layout and each view state apart from the drafts', async () => {
    const store = open()
    const state = (page: number) => ({ version: 1, value: { page } })
    const text = { kind: 'text' as const, path: 'a.ts', source: long('a') }
    await store.save(
      projectKey,
      {
        ...everything([text]),
        viewStates: new Map([
          ['one', state(1)],
          ['two', state(1)]
        ])
      },
      true
    )
    database.asked()
    const nothing = change([])
    await store.save(
      projectKey,
      {
        ...nothing,
        viewStates: new Map([
          ['one', state(2)],
          ['two', null]
        ])
      },
      false
    )
    expect(database.asked()).toEqual(['find head', 'put head', 'put view'])
    await store.save(projectKey, { ...nothing, layout: { ...layout, documents: ['a.ts'] } }, false)
    expect(database.asked()).toEqual(['find head', 'put head', 'put layout'])
    expect(await store.load(projectKey)).toEqual({
      ...layout,
      documents: ['a.ts'],
      viewStates: { one: state(2) },
      drafts: [text]
    })
  })

  it('asks for everything after the site data was deleted', async () => {
    const store = open()
    const draft = { kind: 'text' as const, path: 'a.ts', source: long('a') }
    await store.save(projectKey, everything([draft]), true)
    database.stores.get('parts')!.clear()
    expect(await store.save(projectKey, change([]), false)).toBe(false)
    expect(rows('head')).toEqual([])
    expect(await store.save(projectKey, everything([draft]), true)).toBe(true)
    expect((await store.load(projectKey))?.drafts).toEqual([draft])
  })

  it('writes only the pieces of a large text that an edit touches', async () => {
    const store = open()
    let isFirst = true
    const save = async (source: SourceText) => {
      const drafts = [{ kind: 'text' as const, path: 'a.json', source, baseline: null }]
      await store.save(projectKey, isFirst ? everything(drafts) : change(drafts), isFirst)
      isFirst = false
    }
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
      expect(database.asked()).toEqual(['find head', 'put head', 'put content', 'put draft'])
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
    await store.save(projectKey, everything([]), true)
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
      await store.save(projectKey, change([{ kind: 'text', path: 'a.ts', source }]), false)
      const [draft] = (await store.load(projectKey))!.drafts
      expect(draft?.kind === 'text' && draft.source === source.toString()).toBe(true)
    }
  })

  it('hands the drafts of a closed window to the next one', async () => {
    const drafts: CapturedDraft[] = [
      { kind: 'binary', path: 'a.png', bytes: new Uint8Array(3000).fill(7), baseline: null },
      { kind: 'text', path: 'new.ts', source: long('n') },
      { kind: 'text', path: 'small.ts', source: 'short', baseline: null },
      { kind: 'session', path: 'w', type: 'x', value: { cells: [1, 2] } }
    ]
    const first = open()
    await first.save(projectKey, everything(drafts), true)
    await first.dispose?.()

    const second = open()
    database.asked()
    expect((await second.load(projectKey))?.drafts).toEqual(drafts)
    expect(database.asked()).toEqual(['get all', 'get head'])
    await second.save(projectKey, everything([drafts[1]!]), true)
    expect(contents()).toEqual([long('n')])
    expect((await second.load(projectKey))?.drafts).toEqual([drafts[1]])
  })

  it('keeps the drafts of another window without reading them', async () => {
    const mine = { kind: 'text' as const, path: 'a.ts', source: long('a') }
    const other = { kind: 'text' as const, path: 'b.ts', source: long('b') }
    const [first, second] = [open(), open()]
    await first.save(projectKey, everything([mine]), true)
    database.asked()
    await second.save(projectKey, everything([other]), true)
    expect(database.asked().filter(entry => !entry.startsWith('put'))).toEqual([])
    await second.save(projectKey, change([{ path: 'b.ts', gone: true }]), false)
    expect((await second.load(projectKey))?.drafts).toEqual([mine])
  })

  it('keeps the copy of a closed window where nobody can tell whether it is open', async () => {
    vi.stubGlobal('navigator', {})
    const mine = { kind: 'text' as const, path: 'a.ts', source: 'protected without locks' }
    await open().save(projectKey, everything([mine]), true)
    const second = open()
    await second.load(projectKey)
    await second.save(projectKey, everything([]), true)
    expect((await open().load(projectKey))?.drafts).toEqual([mine])
  })

  it('keeps several drafts of a file in their order', async () => {
    const draft = (source: string) => ({ kind: 'text' as const, path: '1.ts', source })
    const store = open()
    await store.save(
      projectKey,
      {
        ...everything([]),
        drafts: new Map<number | string, CapturedDraft>([
          ['1.ts', draft('open')],
          [10, draft('eleventh')],
          [2, draft('third')]
        ])
      },
      true
    )
    expect((await store.load(projectKey))?.drafts).toEqual(['third', 'eleventh', 'open'].map(draft))
  })

  it('replaces all stores on upgrade and keeps current drafts on reopen', async () => {
    database.stores.set('obsolete', new Map())
    database.stores.set('workspaces', new Map())
    const first = open()
    expect(await first.load(projectKey)).toBeNull()
    expect([...database.stores.keys()]).toEqual(['parts'])
    expect(contents()).toEqual([])
    const drafts = [{ kind: 'text' as const, path: 'a.ts', source: long('a') }]
    await first.save(projectKey, everything(drafts), true)
    expect(await open().load(projectKey)).toEqual({ ...layout, viewStates: {}, drafts })
  })

  it('refuses a draft whose text is missing and keeps the record', async () => {
    const store = open()
    await store.save(
      projectKey,
      everything([{ kind: 'text', path: 'a.ts', source: long('a') }]),
      true
    )
    const parts = database.stores.get('parts')!
    for (const [key, row] of parts) if (row.key[2] === 'content') parts.delete(key)
    await expect(store.load(projectKey)).rejects.toThrow('incomplete')
    expect(rows('draft')).toHaveLength(1)
  })
})
