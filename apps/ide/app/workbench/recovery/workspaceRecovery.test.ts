import { Text } from '@salplabs/pegea/document'
import { encodeFrame } from '@salplabs/protocol'
import { SourceText } from '~/workbench/editor/sourceText'
import { recoveryStorage as createNativeRecoveryStorage } from '~/boot/host/desktop/recovery'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createWorkspaceRecoveryStore,
  type CapturedDraft,
  type RecoveryChange,
  type RecoveryDraft,
  type RecoveryLayout,
  type WindowCopy,
  type WorkspaceRecoveryStorage,
  type WorkspaceRecoveryStore
} from './workspaceRecovery'

const projectKey = 'browser:shared-project'
type TextDraft = Extract<CapturedDraft, { kind: 'text' }>

const draft = (source: string | SourceText): TextDraft => ({
  kind: 'text',
  path: 'a.ts',
  source,
  baseline: 'disk'
})
const layout: RecoveryLayout = {
  groups: [],
  tabGroups: [],
  focusedGroupId: 'main',
  tabs: [],
  documents: []
}
/** All of a window's work, which is only `source` in one file. */
const work = (source?: string, ...others: CapturedDraft[]): RecoveryChange => ({
  layout,
  viewStates: new Map(),
  drafts: new Map([...(source === undefined ? [] : [draft(source)]), ...others].entries())
})
const clock = (now: number) => vi.spyOn(Date, 'now').mockReturnValueOnce(now)

/** Mirrors the transactions and locks of the browser. */
function memoryStorage() {
  const copies = new Map<string, WindowCopy>()
  const active = new Set<string>()
  let tail: Promise<unknown> = Promise.resolve()
  let failure: Error | null = null
  let afterRead: (() => void) | null = null
  const lock = (id: string) => {
    active.add(id)
    return () => void active.delete(id)
  }
  const storage: WorkspaceRecoveryStorage = {
    async read() {
      await tail
      const found = structuredClone([...copies.values()])
      afterRead?.()
      afterRead = null
      return found
    },
    save({ windowId, updatedAt, change, replaces }) {
      const operation = tail.then(() => {
        if (failure) {
          const error = failure
          failure = null
          throw error
        }
        const own = copies.get(windowId)
        if (!replaces && !own) return false
        for (const id of replaces ?? []) copies.delete(id)
        copies.set(windowId, {
          windowId,
          updatedAt,
          layout: change.layout ?? own!.layout,
          viewStates: {},
          drafts: structuredClone([...change.drafts.values()]) as WindowCopy['drafts']
        })
        return true
      })
      tail = operation.catch(() => undefined)
      return operation
    },
    async lockWindow(id) {
      expect(active.has(id)).toBe(false)
      return lock(id)
    },
    takeOver: vi.fn(async (_key, { windowId, updatedAt }) =>
      active.has(windowId) || copies.get(windowId)?.updatedAt !== updatedAt ? null : lock(windowId)
    )
  }
  return {
    storage,
    copies,
    active,
    failNext: () => {
      failure = new Error('Transaction failed')
    },
    afterNextRead: (operation: () => void) => {
      afterRead = operation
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
    await first.save(projectKey, work('first window edit'), true)
    await second.save(projectKey, work(), true)
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([draft('first window edit')])
    await second.save(projectKey, work(), false)
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([draft('first window edit')])
  })

  it('keeps independent edits to the same path in oldest to newest order', async () => {
    const { storage } = memoryStorage()
    const first = owner(storage)
    const second = owner(storage)
    await Promise.all([first.load(projectKey), second.load(projectKey)])
    clock(2)
    await first.save(projectKey, { ...work('newer edit'), layout: { ...layout, tabs: [{}] } }, true)
    clock(1)
    await second.save(projectKey, work('older edit'), true)
    const recovered = await owner(storage).load(projectKey)
    expect(recovered?.drafts).toEqual([draft('older edit'), draft('newer edit')])
    // The layout is the one of the window that saved last.
    expect(recovered?.tabs).toHaveLength(1)
  })

  it('does not remove a live writer loaded by a window that later discards its recovered copy', async () => {
    const { storage } = memoryStorage()
    await owner(storage).save(projectKey, work('live original'), true)
    const second = owner(storage)
    expect((await second.load(projectKey))?.drafts).toEqual([draft('live original')])
    await second.save(projectKey, work('live original'), true)
    await second.save(projectKey, work(), false)
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([draft('live original')])
  })

  it('never claims a writer after load merely because that writer has since closed', async () => {
    const { storage } = memoryStorage()
    const first = owner(storage)
    await first.save(projectKey, work('live at load'), true)
    const second = owner(storage)
    expect((await second.load(projectKey))?.drafts).toEqual([draft('live at load')])
    await first.dispose?.()
    await second.save(projectKey, work(), true)
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([draft('live at load')])
  })

  it('takes over a closed window, so an explicit discard does not revive its drafts on the next reload', async () => {
    const { storage, copies } = memoryStorage()
    const crashed = owner(storage)
    await crashed.save(projectKey, work('crashed draft'), true)
    await crashed.dispose?.()
    const restored = owner(storage)
    expect((await restored.load(projectKey))?.drafts).toEqual([draft('crashed draft')])
    expect(copies.size).toBe(1)
    await restored.save(projectKey, work(), true)
    await restored.dispose?.()
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([])
  })

  it('takes over every closed window at once', async () => {
    const { storage, copies } = memoryStorage()
    const windows = [owner(storage), owner(storage), owner(storage)]
    for (const [index, window] of windows.entries()) {
      clock(index + 1)
      await window.save(projectKey, work(`edit ${index}`), true)
    }
    await windows[0]!.dispose?.()
    await windows[2]!.dispose?.()
    const restored = owner(storage)
    const sources = ['edit 0', 'edit 1', 'edit 2'].map(source => draft(source))
    expect((await restored.load(projectKey))?.drafts).toEqual(sources)
    await restored.save(projectKey, work('merged'), true)
    expect([...copies.values()].flatMap(copy => copy.drafts)).toEqual([
      draft('edit 1'),
      draft('merged')
    ])
  })

  it('leaves a closed window to the first one that loads it, and frees it without a save', async () => {
    const { storage } = memoryStorage()
    const crashed = owner(storage)
    await crashed.save(projectKey, work('crashed draft'), true)
    await crashed.dispose?.()
    const first = owner(storage)
    const second = owner(storage)
    await first.load(projectKey)
    expect((await second.load(projectKey))?.drafts).toEqual([draft('crashed draft')])
    await second.save(projectKey, work(), true)
    await first.dispose?.()
    const third = owner(storage)
    expect((await third.load(projectKey))?.drafts).toEqual([draft('crashed draft')])
    await third.save(projectKey, work(), true)
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([])
  })

  it('preserves a writer that advances between the read and the take-over', async () => {
    const { storage, copies, afterNextRead } = memoryStorage()
    const closed = owner(storage)
    await closed.save(projectKey, work('initial'), true)
    await closed.dispose?.()
    afterNextRead(() => {
      const [copy] = copies.values()
      copies.set(copy!.windowId, {
        ...copy!,
        updatedAt: copy!.updatedAt + 1,
        drafts: [draft('advanced concurrently') as RecoveryDraft]
      })
    })
    const reopening = owner(storage)
    expect((await reopening.load(projectKey))?.drafts).toEqual([draft('advanced concurrently')])
    await reopening.save(projectKey, work(), true)
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([
      draft('advanced concurrently')
    ])
  })

  it('retains previous copies after a failed save', async () => {
    const { storage, copies, failNext } = memoryStorage()
    const first = owner(storage)
    await first.save(projectKey, work('safe draft'), true)
    const previous = structuredClone([...copies.values()])
    failNext()
    await expect(first.save(projectKey, work(), false)).rejects.toThrow('Transaction failed')
    expect([...copies.values()]).toEqual(previous)
    await first.dispose?.()
    const restored = owner(storage)
    await restored.load(projectKey)
    failNext()
    await expect(restored.save(projectKey, work(), true)).rejects.toThrow('Transaction failed')
    expect([...copies.values()]).toEqual(previous)
    // The closed window is still taken over, so the next save replaces its copy.
    await restored.save(projectKey, work('later'), true)
    expect([...copies.values()].flatMap(copy => copy.drafts)).toEqual([draft('later')])
  })

  it('asks for everything when the copy of the window is gone', async () => {
    const { storage, copies } = memoryStorage()
    const store = owner(storage)
    await store.save(projectKey, work('one'), true)
    copies.clear()
    expect(await store.save(projectKey, work('two'), false)).toBe(false)
    expect(copies.size).toBe(0)
    expect(await store.save(projectKey, work('two'), true)).toBe(true)
  })

  it('refuses to publish an unprotected writer when acquiring its sentinel fails', async () => {
    const memory = memoryStorage()
    const store = owner({
      ...memory.storage,
      lockWindow: async () => {
        throw new Error('Owner lock unavailable')
      }
    })
    await expect(store.load(projectKey)).rejects.toThrow('Owner lock unavailable')
    await expect(store.save(projectKey, work('unprotected'), true)).rejects.toThrow(
      'Owner lock unavailable'
    )
    expect(memory.copies.size).toBe(0)
  })

  it('takes its writer lock on creation, before any project is known', async () => {
    const { storage, active } = memoryStorage()
    owner(storage)
    await Promise.resolve()
    expect(active.size).toBe(1)
  })

  it('serves the next matching load from a prefetch and reads normally otherwise', async () => {
    const memory = memoryStorage()
    const saved = owner(memory.storage)
    await saved.save(projectKey, work('saved'), true)
    await saved.dispose?.()
    const read = vi.spyOn(memory.storage, 'read')
    const store = owner(memory.storage)
    store.prefetch?.(projectKey)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    expect((await store.load(projectKey))?.drafts).toEqual([draft('saved')])
    expect(read).toHaveBeenCalledTimes(1)
    // The prefetch is used once; later loads read the current record.
    await store.load(projectKey)
    expect(read).toHaveBeenCalledTimes(2)
    await store.dispose?.()

    const other = owner(memory.storage)
    other.prefetch?.('browser:other-project')
    expect((await other.load(projectKey))?.drafts).toEqual([draft('saved')])
    expect(read.mock.calls.map(([key]) => key).slice(-2)).toEqual([
      'browser:other-project',
      projectKey
    ])
  })

  it('releases its sentinel after queued writes finish and rejects new work after dispose', async () => {
    const { storage, active } = memoryStorage()
    const store = owner(storage)
    const saving = store.save(projectKey, work('last checkpoint'), true)
    const disposing = store.dispose?.()
    await saving
    await disposing
    expect(active.size).toBe(0)
    await expect(store.save(projectKey, work(), false)).rejects.toThrow('storage is closed')
    expect((await owner(storage).load(projectKey))?.drafts).toEqual([draft('last checkpoint')])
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

  const open = (native: ReturnType<typeof nativeFiles>) =>
    owner(createNativeRecoveryStorage(native.transport))

  it('stores the text of an open file as a string', async () => {
    const store = open(nativeFiles())
    const source = new SourceText(Text.of('one\ntwo'), '\r\n')
    await store.save(projectKey, work(undefined, draft(source)), true)
    expect((await store.load(projectKey))?.drafts).toEqual([draft('one\r\ntwo')])
  })

  it('changes only what a later save contains', async () => {
    const native = nativeFiles()
    const store = open(native)
    const state = { version: 1, value: { page: 1 } }
    const other = { ...draft('kept'), path: 'b.ts' }
    await store.save(
      projectKey,
      {
        layout,
        viewStates: new Map([
          ['one', state],
          ['two', state]
        ]),
        drafts: new Map<string, CapturedDraft>([
          ['a.ts', draft('first')],
          ['b.ts', other]
        ])
      },
      true
    )
    await store.save(
      projectKey,
      { viewStates: new Map([['one', null]]), drafts: new Map([['a.ts', draft('second')]]) },
      false
    )
    expect(await store.load(projectKey)).toEqual({
      ...layout,
      viewStates: { two: state },
      drafts: [draft('second'), other]
    })
    await store.save(
      projectKey,
      { viewStates: new Map(), drafts: new Map([['a.ts', null]]) },
      false
    )
    expect((await store.load(projectKey))?.drafts).toEqual([other])
    native.files.clear()
    const nothing = { viewStates: new Map(), drafts: new Map() }
    await expect(store.load(projectKey)).resolves.toBeNull()
    expect(await store.save(projectKey, nothing, false)).toBe(false)
  })

  it('restores a closed writer without republishing drafts until the next save', async () => {
    const native = nativeFiles()
    const old = open(native)
    await old.save(projectKey, work('original'), true)
    await old.dispose?.()
    native.transport.writeNativeWorkspaceRecovery.mockClear()
    native.transport.readNativeWorkspaceRecovery.mockClear()
    const restored = open(native)
    expect((await restored.load(projectKey))?.drafts).toMatchObject([{ source: 'original' }])
    expect(native.transport.readNativeWorkspaceRecovery).toHaveBeenCalledOnce()
    expect(native.transport.writeNativeWorkspaceRecovery).not.toHaveBeenCalled()
    const concurrent = open(native)
    await concurrent.load(projectKey)
    await concurrent.save(projectKey, work('other'), true)
    await restored.save(projectKey, work('edited'), true)
    expect((await restored.load(projectKey))?.drafts).toMatchObject([
      { source: 'other' },
      { source: 'edited' }
    ])
  })

  it('releases an adopted journal on close even without a checkpoint', async () => {
    const native = nativeFiles()
    const original = open(native)
    await original.save(projectKey, work('original'), true)
    await original.dispose?.()
    const restored = open(native)
    await restored.load(projectKey)
    await restored.dispose?.()
    const next = open(native)
    await next.load(projectKey)
    await next.save(projectKey, work(), true)
    expect((await next.load(projectKey))?.drafts).toEqual([])
  })

  it('skips redundant reads between checkpoints but merges intervening writes', async () => {
    const native = nativeFiles()
    const a = open(native)
    const b = open(native)
    await a.save(projectKey, work('one'), true)
    native.transport.readNativeWorkspaceRecovery.mockClear()
    await a.save(projectKey, work('two'), false)
    expect(native.transport.readNativeWorkspaceRecovery).not.toHaveBeenCalled()
    await b.save(projectKey, work('other'), true)
    await new Promise(resolve => setTimeout(resolve, 2))
    await a.save(projectKey, work('three'), false)
    expect((await a.load(projectKey))?.drafts).toMatchObject([
      { source: 'other' },
      { source: 'three' }
    ])
  })

  it('retries a checkpoint after a different writer commits first', async () => {
    const native = nativeFiles()
    const first = createNativeRecoveryStorage(native.transport)
    await first.read(projectKey)
    expect(native.files.size).toBe(0)
    const b = open(native)
    await b.save(projectKey, work('second writer'), true)
    const calls = native.transport.writeNativeWorkspaceRecovery.mock.calls.length
    await new Promise(resolve => setTimeout(resolve, 2))
    await owner(first).save(projectKey, work('first writer'), true)
    expect(native.transport.writeNativeWorkspaceRecovery.mock.calls.length - calls).toBe(2)
    expect((await b.load(projectKey))?.drafts).toMatchObject([
      { source: 'second writer' },
      { source: 'first writer' }
    ])
  })

  it('preserves both live writers across concurrent saves and discard', async () => {
    const native = nativeFiles()
    const a = open(native)
    const b = open(native)
    await Promise.all([a.save(projectKey, work('a'), true), b.save(projectKey, work('b'), true)])
    expect((await a.load(projectKey))?.drafts).toHaveLength(2)
    await a.save(projectKey, work(), true)
    expect((await b.load(projectKey))?.drafts).toMatchObject([{ source: 'b' }])
    await Promise.all([a.dispose?.(), b.dispose?.()])
    expect((await open(native).load(projectKey))?.drafts).toMatchObject([{ source: 'b' }])
  })

  it('keeps journals in the shell and restores binary drafts across launches', async () => {
    const native = nativeFiles()
    const bytes = new Uint8Array([1, 2, 3, 250])
    const first = open(native)
    const texture = { kind: 'binary' as const, path: 'texture.png', bytes, baseline: null }
    await first.save(projectKey, work('draft', texture), true)
    await first.dispose?.()

    // The next launch is a new writer; it adopts the copy the closed one left.
    const loaded = await open(native).load(projectKey)
    expect(loaded?.drafts).toHaveLength(2)
    const binary = loaded?.drafts.find(draft => draft.kind === 'binary')
    expect(binary?.kind === 'binary' && [...binary.bytes]).toEqual([...bytes])
  })

  it('refuses values a frame would bring back changed', async () => {
    const store = open(nativeFiles())
    const unsafe = (value: unknown) =>
      store.save(
        projectKey,
        work(undefined, { kind: 'session', path: 'w', type: 'x', value }),
        true
      )
    await expect(unsafe({ cells: new Map([[1, 2]]) })).rejects.toThrow(/cannot store Map at draft/)
    await expect(unsafe(new Float32Array([1]))).rejects.toThrow(/Float32Array/)
  })

  const journal = (record: unknown) => ({ revision: 'r', frame: encodeFrame({ record }) })

  it('leaves unsupported records untouched when either reading or writing', async () => {
    const native = nativeFiles()
    for (const record of [
      { version: 99, important: 'unrecognized future draft' },
      { version: 3, copies: [{ windowId: 'w' }] },
      { version: 3 },
      { drafts: [draft('bare')] }
    ]) {
      const stored = journal(record)
      native.files.set(projectKey, stored)
      const store = open(native)
      await expect(store.load(projectKey)).rejects.toThrow('unsupported format')
      await expect(store.save(projectKey, work(), true)).rejects.toThrow('unsupported format')
      expect(native.files.get(projectKey)).toBe(stored)
    }
  })

  it('starts anew over the journal of an older version, as the browser does', async () => {
    const native = nativeFiles()
    native.files.set(projectKey, journal({ version: 2, projectKey, writers: [] }))
    const store = open(native)
    expect(await store.load(projectKey)).toBeNull()
    await store.save(projectKey, work('new'), true)
    expect((await store.load(projectKey))?.drafts).toEqual([draft('new')])
  })
})

it('drains queued saves before releasing the window even if an earlier save failed', async () => {
  const { storage, active, failNext } = memoryStorage()
  const window = owner(storage)
  failNext()
  const failed = window.save(projectKey, work('first'), true)
  const saved = window.save(projectKey, work('last'), true)
  const closing = window.dispose!()
  await expect(failed).rejects.toThrow('Transaction failed')
  await expect(saved).resolves.toBe(true)
  await closing
  expect(active.size).toBe(0)
  expect((await owner(storage).load(projectKey))?.drafts).toEqual([draft('last')])
})
