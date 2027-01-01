import { expect, it, onTestFinished, vi } from 'vitest'
import { recoveryFixture } from '../../../test/recoveryFixture'
import { memoryRecoveryStore } from '../../../test/recoveryStore'
import { createBinaryResource } from '~/workbench/resources/binaryResource'
import { trackResourceWork } from '~/workbench/resources/resourcePendingWork'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { RecoveredWork } from './workspaceRecovery'

type Fixture = ReturnType<typeof recoveryFixture>

async function openFixture(...options: Parameters<typeof recoveryFixture>): Promise<Fixture> {
  const f = recoveryFixture(...options)
  onTestFinished(f.close)
  await f.recovery.open(f.initialProject)
  return f
}

async function edit(f: Fixture, path: string, source: string) {
  const disk = f.disk.get(path)
  f.documents.open({ path, content: typeof disk === 'string' ? disk : '', preview: false })
  const resource = f.documents.getResource(path)!
  await resource.commit(source, { allowInvalid: true })
  return resource
}

const discardAll = (f: Fixture) =>
  f.recovery.discard(new DiscardedEdits(f.documents.unsavedWork.filesNow('everything')))

/** A file of bytes that can be edited, saved and encoded again. */
async function openBytes(f: Fixture, path: string) {
  const encode = vi.fn((value: number[]) => Uint8Array.from(value))
  f.disk.set(path, new Uint8Array([1]))
  const resource = createBinaryResource<number[]>({
    identity: `binary:${path}`,
    sourcePaths: [path],
    decode: bytes => [...bytes],
    encode,
    clone: value => [...value],
    encodeOnCommit: false,
    save: bytes =>
      f.documents.controller.write(path, async () => {
        f.disk.set(path, bytes)
      })
  })
  const handle = f.documents.resources.acquire(resource.identity, () => resource)
  onTestFinished(() => handle.release())
  await resource.load(new Uint8Array([1]))
  return { resource, encode }
}

const draftsOf = (f: Fixture) =>
  (f.snapshot()?.drafts ?? []).toSorted((left, right) => left.path.localeCompare(right.path))
const text = (path: string, source: string, baseline: string | null) => ({
  kind: 'text' as const,
  path,
  source,
  baseline
})

it('keeps every draft while other files, tabs and groups change', async () => {
  const f = await openFixture()
  const { resource } = await openBytes(f, 'a.mcstructure')
  await resource.commit([2, 3])
  await edit(f, 'a.ts', 'first')
  await f.recovery.checkpoint()
  const bytes = {
    kind: 'binary' as const,
    path: 'a.mcstructure',
    bytes: new Uint8Array([2, 3]),
    baseline: new Uint8Array([1])
  }
  expect(draftsOf(f)).toEqual([bytes, text('a.ts', 'first', 'const a = 1')])

  await edit(f, 'b.ts', 'second')
  f.documents.createGroupBeside(f.documents.focusedGroupId(), 'after')
  await f.recovery.checkpoint()
  expect(f.snapshot()?.groups).toHaveLength(2)
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([
    bytes,
    text('a.ts', 'first', 'const a = 1'),
    text('b.ts', 'second', 'export const b = 2')
  ])
})

it('drops a draft once its file is saved or has no changes any more', async () => {
  const f = await openFixture()
  const a = await edit(f, 'a.ts', 'saved')
  const b = await edit(f, 'b.ts', 'undone')
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toHaveLength(2)
  await a.save()
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([text('b.ts', 'undone', 'export const b = 2')])
  await b.undo()
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([])
})

it('drops an undone stroke while the restored pixels are still being encoded', async () => {
  const f = await openFixture()
  const path = 'stroke.png'
  const encoding = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const resource = createBinaryResource<number>({
    identity: `binary:${path}`,
    sourcePaths: [path],
    decode: bytes => bytes[0]!,
    encode: async pixel => {
      if (pixel === 1) {
        started.resolve()
        await encoding.promise
      }
      return Uint8Array.of(pixel)
    },
    clone: pixel => pixel,
    onOverlay: ({ bytes, dirty }) => {
      f.documents.controller.sources.setRevision(path, bytes, dirty)
    }
  })
  const handle = f.documents.resources.acquire(resource.identity, () => resource)
  onTestFinished(() => handle.release())
  await resource.load(Uint8Array.of(1))
  await resource.commit(2)
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toHaveLength(1)
  const undo = resource.undo()
  try {
    await started.promise
    await f.recovery.checkpoint()
    expect(draftsOf(f)).toEqual([])
  } finally {
    encoding.resolve()
    await undo
  }
})

it('updates the stored baseline automatically when a slow save finishes', async () => {
  const f = await openFixture()
  const resource = await edit(f, 'a.ts', 'saved')
  const disk = Promise.withResolvers<void>()
  f.writeText.mockImplementationOnce(async (path, source) => {
    await disk.promise
    f.disk.set(path, source)
  })
  const saving = resource.save()
  try {
    await vi.waitFor(() => expect(f.writeText).toHaveBeenCalled())
    await resource.commit('typed on', { allowInvalid: true })
    await vi.waitFor(() => expect(draftsOf(f)).toEqual([text('a.ts', 'typed on', 'const a = 1')]))
  } finally {
    disk.resolve()
    await saving
  }
  await vi.waitFor(() => expect(draftsOf(f)).toEqual([text('a.ts', 'typed on', 'saved')]))
})

it('knows the new disk version of files that were edited again while they were saved', async () => {
  const f = await openFixture()
  const resource = await edit(f, 'a.ts', 'saved')
  const { resource: bytes } = await openBytes(f, 'a.mcstructure')
  await bytes.commit([2])
  const disk = Promise.withResolvers<void>()
  f.writeText.mockImplementationOnce(async (path, source) => {
    await disk.promise
    f.disk.set(path, source)
  })
  const write = vi.spyOn(f.documents.controller, 'write').mockImplementationOnce(async () => {
    await disk.promise
    return undefined as never
  })
  const saving = Promise.all([resource.save(), bytes.save()])
  await vi.waitFor(() => {
    expect(f.writeText).toHaveBeenCalled()
    expect(write).toHaveBeenCalled()
  })
  await resource.commit('typed on', { allowInvalid: true })
  await bytes.commit([3])
  disk.resolve()
  await saving
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([
    {
      kind: 'binary',
      path: 'a.mcstructure',
      bytes: new Uint8Array([3]),
      baseline: new Uint8Array([2])
    },
    text('a.ts', 'typed on', 'saved')
  ])
})

it('knows the disk version that the user saw in a conflict and replaces', async () => {
  const f = await openFixture()
  const { resource } = await openBytes(f, 'a.mcstructure')
  await resource.commit([2])
  await f.recovery.checkpoint()
  // Both happen before the next checkpoint.
  expect(await resource.applyExternal(new Uint8Array([7]))).toBe('conflict')
  expect(await resource.resolveConflict(false)).toBe(true)
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([
    {
      kind: 'binary',
      path: 'a.mcstructure',
      bytes: new Uint8Array([2]),
      baseline: new Uint8Array([7])
    }
  ])
})

it('stores the draft of a renamed file under its new path only', async () => {
  const f = await openFixture()
  await edit(f, 'a.ts', 'draft')
  await f.recovery.checkpoint()
  f.documents.remapPath('a.ts', 'c.ts')
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([text('c.ts', 'draft', 'const a = 1')])
})

it('writes everything that a failed checkpoint could not', async () => {
  const f = await openFixture()
  await edit(f, 'a.ts', 'first')
  await f.recovery.checkpoint()
  vi.mocked(f.store.save).mockRejectedValueOnce(new Error('The disk is full.'))
  await edit(f, 'a.ts', 'second')
  const b = await edit(f, 'b.ts', 'other')
  await expect(f.recovery.checkpoint()).rejects.toThrow('The disk is full.')
  await b.undo()
  await edit(f, 'notes.ts', 'third')
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([
    text('a.ts', 'second', 'const a = 1'),
    expect.objectContaining({ path: 'notes.ts', source: 'third' })
  ])
  expect(f.snapshot()?.tabs.map(tab => tab.path)).toEqual(['a.ts', 'b.ts', 'notes.ts'])
})

it('brings discarded drafts back when the user stays in the project', async () => {
  const f = await openFixture()
  await edit(f, 'a.ts', 'draft')
  f.disk.set('a.png', new Uint8Array([1]))
  f.documents.controller.sources.set('a.png', new Uint8Array([2]))
  await f.recovery.checkpoint()
  const before = draftsOf(f)
  expect(before).toHaveLength(2)
  await discardAll(f)
  expect(draftsOf(f)).toEqual([])
  await f.recovery.resumeDiscarded()
  expect(draftsOf(f)).toEqual(before)
})

it('records an edit made after the changes were discarded', async () => {
  const f = await openFixture()
  await edit(f, 'a.ts', 'discarded')
  await edit(f, 'b.ts', 'discarded, too')
  await discardAll(f)
  await edit(f, 'a.ts', 'new')
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([text('a.ts', 'new', 'const a = 1')])
})

it('leaves the stored work alone until a failed restore succeeds', async () => {
  const first = await openFixture()
  await edit(first, 'a.ts', 'draft')
  await first.recovery.checkpoint()
  const stored: RecoveredWork = structuredClone(first.snapshot()!)
  stored.drafts.push({
    kind: 'binary',
    path: 'gone.png',
    bytes: new Uint8Array([7]),
    baseline: null
  })

  const second = recoveryFixture(first.store)
  onTestFinished(second.close)
  vi.mocked(first.store.load).mockResolvedValue(stored)
  vi.mocked(first.store.save).mockClear()
  const flush = vi.spyOn(second.documents.controller, 'flush')
  flush.mockRejectedValueOnce(new Error('Failed to finish restore'))
  await second.recovery.open(second.initialProject)
  expect(second.recovery.ready()).toBe(false)
  await second.recovery.checkpoint()
  await edit(second, 'b.ts', 'typed meanwhile')
  await second.recovery.checkpoint()
  expect(first.store.save).not.toHaveBeenCalled()

  await second.recovery.retry()
  expect(second.recovery.ready()).toBe(true)
  await second.recovery.checkpoint()
  expect(second.recovery.retainedPaths()).toEqual(['gone.png'])
  expect(draftsOf(first)).toEqual([
    text('a.ts', 'draft', 'const a = 1'),
    text('b.ts', 'typed meanwhile', 'export const b = 2'),
    stored.drafts[1]
  ])
})

it('discards only what could not be opened after a failed restore', async () => {
  const first = await openFixture()
  await edit(first, 'a.ts', 'draft')
  await first.recovery.checkpoint()
  const stored: RecoveredWork = structuredClone(first.snapshot()!)
  stored.drafts.push({
    kind: 'binary',
    path: 'gone.png',
    bytes: new Uint8Array([7]),
    baseline: null
  })
  const second = recoveryFixture(first.store)
  onTestFinished(second.close)
  vi.mocked(first.store.load).mockResolvedValue(stored)
  vi.spyOn(second.documents.controller, 'flush').mockRejectedValueOnce(new Error('No.'))
  await second.recovery.open(second.initialProject)
  await second.recovery.discardRetained()
  expect(draftsOf(first)).toEqual([text('a.ts', 'draft', 'const a = 1')])
  expect(first.snapshot()?.tabs).toEqual(stored.tabs)
})

it('encodes and stores a file only after it changed', async () => {
  const f = await openFixture()
  const { resource, encode } = await openBytes(f, 'a.mcstructure')
  await resource.commit([2])
  await edit(f, 'a.ts', 'first')
  await f.recovery.checkpoint()
  const save = vi.mocked(f.store.save)
  const savedDrafts = () => [...save.mock.lastCall![1].drafts.keys()]
  expect(savedDrafts()).toEqual(['a.mcstructure', 'a.ts'])

  encode.mockClear()
  save.mockClear()
  await f.recovery.checkpoint()
  expect(save).not.toHaveBeenCalled()
  await edit(f, 'a.ts', 'second')
  await f.recovery.checkpoint()
  expect(savedDrafts()).toEqual(['a.ts'])
  expect(save.mock.lastCall![1].layout).toBeUndefined()
  expect(encode).not.toHaveBeenCalled()
  await resource.commit([3])
  await f.recovery.checkpoint()
  expect(savedDrafts()).toEqual(['a.mcstructure'])
  expect(encode).toHaveBeenCalledOnce()
})

it('stores everything again after the site data was deleted', async () => {
  const store = memoryRecoveryStore()
  const f = await openFixture(store)
  await edit(f, 'a.ts', 'first')
  await f.recovery.checkpoint()
  const before = structuredClone(store.snapshot())
  store.forget()
  await edit(f, 'b.ts', 'second')
  await f.recovery.checkpoint()
  expect(store.snapshot()?.drafts).toEqual([
    ...before!.drafts,
    text('b.ts', 'second', 'export const b = 2')
  ])
  expect(store.snapshot()?.tabs).toHaveLength(2)
  expect(f.recovery.error()).toBeNull()
})

it('keeps changes discarded that a running checkpoint stores', async () => {
  const store = memoryRecoveryStore()
  const { save } = store
  const f = await openFixture(store)
  await edit(f, 'a.ts', 'draft')
  const disk = Promise.withResolvers<void>()
  const keep = save.getMockImplementation()!
  save.mockImplementationOnce(async (...args) => {
    await disk.promise
    return keep(...args)
  })
  const running = f.recovery.checkpoint()
  await vi.waitFor(() => expect(save).toHaveBeenCalled())
  const discarding = discardAll(f)
  await new Promise(resolve => setTimeout(resolve, 5))
  disk.resolve()
  await Promise.all([running, discarding])
  expect(save).toHaveBeenCalledTimes(2)
  expect(store.snapshot()?.drafts).toEqual([])
})

it('opens the newest draft of a file on Retry and keeps the older one', async () => {
  const draft = { kind: 'binary' as const, path: 'late.bin', baseline: new Uint8Array([1]) }
  const store = memoryRecoveryStore({
    groups: [],
    tabGroups: [],
    focusedGroupId: 'main',
    tabs: [],
    documents: [],
    viewStates: {},
    drafts: [
      { ...draft, bytes: new Uint8Array([2]) },
      { ...draft, bytes: new Uint8Array([3]) }
    ]
  })
  const f = await openFixture(store)
  expect(f.recovery.retainedPaths()).toEqual(['late.bin'])
  const { resource } = await openBytes(f, 'late.bin')
  await f.recovery.retry()
  expect(resource.snapshot()).toMatchObject({ value: [3], dirty: true, conflict: false })
  expect(f.recovery.retainedPaths()).toEqual(['late.bin'])
  expect(
    store.snapshot()?.drafts.map(saved => saved.kind === 'binary' && [...saved.bytes])
  ).toEqual([[2], [3]])
})

it('captures a keystroke before its deferred publication', async () => {
  const f = await openFixture()
  const resource = await edit(f, 'a.ts', 'before')
  const file = resource.document
  file.edit({ changes: [{ from: 0, to: 6, insert: file.text.create('after') }] })
  await f.recovery.checkpoint()
  expect(draftsOf(f)).toEqual([text('a.ts', 'after', 'const a = 1')])
})

it('takes pending pane input without interrupting typing in other files', async () => {
  const f = await openFixture()
  const a = await edit(f, 'a.ts', 'before')
  const b = await edit(f, 'b.ts', 'old')
  const [first, second] = f.documents.groupStore.listTabs()
  const idle = vi.fn()
  const pending = vi.fn(async () => {
    await b.commit('pane input')
  })
  f.documents.tabHost.connectPane(first!.id, () => ({ hasPendingEdits: () => false, flush: idle }))
  f.documents.tabHost.connectPane(second!.id, () => ({
    hasPendingEdits: () => true,
    flush: pending
  }))
  const flush = vi.spyOn(a, 'flush')
  const flushEdits = vi.spyOn(a, 'flushEdits')
  const file = a.document
  file.edit({ changes: [{ from: 0, to: 6, insert: file.text.create('typing') }] })
  await f.recovery.checkpoint()
  expect(flush).not.toHaveBeenCalled()
  expect(flushEdits).not.toHaveBeenCalled()
  expect(idle).not.toHaveBeenCalled()
  expect(pending).toHaveBeenCalledOnce()
  expect(draftsOf(f)).toEqual([
    text('a.ts', 'typing', 'const a = 1'),
    text('b.ts', 'pane input', 'export const b = 2')
  ])
})

it.each(['document', 'pane'])('waits for a queued %s edit before listing files', async kind => {
  const f = await openFixture()
  const resource = await edit(f, 'a.ts', 'before')
  const gate = Promise.withResolvers<void>()
  const queued =
    kind === 'document'
      ? resource.edit(async () => {
          await gate.promise
          return 'after'
        })
      : trackResourceWork(
          resource,
          gate.promise.then(() => resource.commit('after'))
        )
  const checkpoint = f.recovery.checkpoint()
  await new Promise(resolve => setTimeout(resolve, 0))
  gate.resolve()
  await Promise.all([checkpoint, queued])
  expect(draftsOf(f)).toEqual([text('a.ts', 'after', 'const a = 1')])
})
