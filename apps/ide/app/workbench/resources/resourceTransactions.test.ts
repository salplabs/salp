import { Text } from '@salplabs/pegea/document'
import { afterEach, expect, it, vi } from 'vitest'
import { resourceHistory } from '@salplabs/ide-core/workspace'
import { createDocumentResource } from './documentResource'
import { EditorResourceRegistry } from './editorResourceStore'
import { commitDocumentTransaction } from './resourceCollection'

const stores: EditorResourceRegistry[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.clear()
})
async function fixture(limit = 100, reuse = false) {
  const store = new EditorResourceRegistry()
  stores.push(store)
  if (reuse) store.clear()
  const overlays = new Map<string, string>()
  const handles = ['a', 'b'].map(path =>
    store.acquire('document:text:' + path, () =>
      createDocumentResource({
        identity: path,
        path,
        initialSource: path,
        historyLimit: limit,
        onOverlay: ({ source }) => {
          overlays.set(path, source.toString())
        }
      })
    )
  )
  const [a, b] = handles.map(handle => handle.resource)
  await Promise.all([a!.flush(), b!.flush()])
  const transaction = store.transactions.create()
  await commitDocumentTransaction(
    [
      { resource: a!, source: 'A' },
      { resource: b!, source: 'B' }
    ],
    transaction
  )
  return {
    store,
    a: a!,
    b: b!,
    handles,
    transaction,
    overlays,
    history: resourceHistory(() => [a!, b!])
  }
}

it('undoes source and sidecar together from either canonical source view', async () => {
  const f = await fixture()
  expect(f.a.history.peekUndo()?.transaction).toBe(f.b.history.peekUndo()?.transaction)
  expect(await f.a.undo()).toBe(true)
  expect([f.a.source.value, f.b.source.value]).toEqual(['a', 'b'])
  expect(await f.b.redo()).toBe(true)
  expect([f.a.source.value, f.b.source.value]).toEqual(['A', 'B'])
})

it('blocks the whole gesture while a peer has an intervening edit, then follows canonical chronology', async () => {
  const f = await fixture()
  await f.b.commit('newer', { allowInvalid: true })
  expect(await f.a.undo()).toBe(false)
  expect([f.a.source.value, f.b.source.value]).toEqual(['A', 'newer'])
  expect(await f.history.move('undo')).toBe(true)
  expect(f.b.source.value).toBe('B')
  expect(await f.a.undo()).toBe(true)
  expect([f.a.source.value, f.b.source.value]).toEqual(['a', 'b'])
})

it.each(['undo', 'redo'] as const)(
  'serializes simultaneous cross-view undo/%s without a reservation deadlock',
  async second => {
    const f = await fixture()
    const results = await Promise.all([f.a.undo(), f.b[second]()])
    expect(results).toEqual([true, second === 'redo'])
    expect([f.a.source.value, f.b.source.value]).toEqual(
      second === 'redo' ? ['A', 'B'] : ['a', 'b']
    )
  }
)

it('routes standalone documents through the grouped owner before reserving either queue', async () => {
  const a = createDocumentResource({
    identity: 'a',
    initialSource: 'a'
  })
  const b = createDocumentResource({
    identity: 'b',
    initialSource: 'b'
  })
  await Promise.all([a.flush(), b.flush()])
  await commitDocumentTransaction(
    [
      { resource: a, source: 'A' },
      { resource: b, source: 'B' }
    ],
    a.createTransaction()
  )
  expect(await Promise.all([a.undo(), b.undo()])).toEqual([true, false])
  a.dispose()
  b.dispose()
})

it('keeps the latest overlay and view when a source edit is admitted behind an undo reservation', async () => {
  const f = await fixture()
  const restore = vi.fn()
  f.transaction.restore.add(restore)
  const undo = f.a.undo()
  const edit = f.a.commit('newest', { allowInvalid: true })
  await Promise.all([undo, edit])
  expect(f.a.source.value).toBe('newest')
  expect(f.overlays.get('a')).toBe('newest')
  expect(restore).not.toHaveBeenCalled()
})

it('does not revisit a closed peer until an edit drops its shared step', async () => {
  const f = await fixture(2)
  f.b.markClean()
  f.handles[1]!.release()
  const entries = vi.spyOn(f.b, 'transactionEntries')
  const file = f.a.document
  const type = () => file.edit({ changes: [{ from: 0, to: 0, insert: file.text.create('x') }] })
  type()
  await Promise.resolve()
  expect(entries).not.toHaveBeenCalled()
  type()
  await Promise.resolve()
  expect(f.store.forPath('b')).toEqual([])
})

it('keeps a grouped peer alive across close/reopen and collects it when the owning history resets', async () => {
  const f = await fixture()
  f.b.markClean()
  f.handles[1]!.release()
  expect(f.store.forPath('b')).toContain(f.b)
  const reopened = f.store.acquire('document:text:b', () => {
    throw new Error('Must reuse canonical peer')
  })
  expect(reopened.resource).toBe(f.b)
  reopened.release()
  await f.a.load('disk', true)
  await Promise.resolve()
  expect(f.store.forPath('b')).toEqual([])
})

it.each([false, true])(
  'does not collect a retained peer between staging members when history trimming removes an old group (reused: %s)',
  async reuse => {
    const f = await fixture(1, reuse)
    f.handles[1]!.release()
    await commitDocumentTransaction(
      [
        { resource: f.a, source: 'AA' },
        { resource: f.b, source: 'BB' }
      ],
      f.store.transactions.create()
    )
    expect(f.store.forPath('b')).toContain(f.b)
    expect(await f.a.undo()).toBe(true)
    expect([f.a.source.value, f.b.source.value]).toEqual(['A', 'B'])
  }
)

it('walks no history for an edit next to a closed file of the same step', async () => {
  const f = await fixture()
  f.handles[1]!.release()
  const walks = vi.spyOn(f.a, 'transactionEntries')
  f.a.document.edit({ changes: [{ from: 0, to: 0, insert: Text.of('x') }] })
  await f.a.commit('newer', { allowInvalid: true })
  await Promise.resolve()
  expect(walks).not.toHaveBeenCalled()
  expect(f.store.forPath('b')).toContain(f.b)
})

it('lets a closed file go once a new edit replaces the undone step it shared', async () => {
  const f = await fixture()
  f.handles[1]!.release()
  expect(await f.a.undo()).toBe(true)
  expect(f.store.forPath('b')).toContain(f.b)
  await f.a.commit('another way', { allowInvalid: true })
  await Promise.resolve()
  expect(f.store.forPath('b')).toEqual([])
})

it('undoes and redoes edits of other files next to a shared step that one file has dropped', async () => {
  const store = new EditorResourceRegistry()
  stores.push(store)
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(
    path => store.acquireDocument(path, { initialSource: path }).resource
  )
  const history = resourceHistory(() => [a!, b!, c!, d!])
  const sources = () => [a, b, c, d].map(file => file!.snapshot().source).join(' ')
  await Promise.all([a, b, c, d].map(file => file!.flush()))
  const edit = (files: (typeof a)[]) =>
    commitDocumentTransaction(
      files.map(file => ({ resource: file!, source: `${file!.snapshot().source}+` })),
      store.transactions.create()
    )
  await edit([c])
  await edit([b, d])
  await edit([a, b])
  for (const file of [a, b, c, d]) file!.markClean()
  expect(await a!.applyExternal('x')).toBe('applied')

  // Undoing the step of b and d would need b to undo the dropped one first.
  expect(history.canUndo).toBe(true)
  expect(await history.move('undo')).toBe(true)
  expect(sources()).toBe('x b++ c d+')
  expect(history.canUndo).toBe(false)
  expect(await history.move('redo')).toBe(true)
  expect(sources()).toBe('x b++ c+ d+')
})

it('reads each history only a few times when a shared step blocks many others', async () => {
  const store = new EditorResourceRegistry()
  stores.push(store)
  const [a, b] = ['a', 'b'].map(
    path => store.acquireDocument(path, { initialSource: path }).resource
  )
  await Promise.all([a!.flush(), b!.flush()])
  for (let edit = 0; edit < 20; edit++) await a!.commit(`a${edit}`)
  await commitDocumentTransaction(
    [a!, b!].map(resource => ({ resource, source: 'shared' })),
    store.transactions.create()
  )
  for (const file of [a, b]) file!.markClean()
  expect(await b!.applyExternal('x')).toBe('applied')
  const reads = vi.spyOn(a!, 'transactionEntries')
  const history = resourceHistory(() => [a!, b!])
  expect(history.canUndo).toBe(false)
  expect(reads.mock.calls.length).toBeLessThanOrEqual(2)
})

it('redoes a later edit of a file that has dropped an undone shared step', async () => {
  const f = await fixture()
  for (const file of [f.a, f.b]) file.markClean()
  expect(await f.a.undo()).toBe(true)
  await f.a.load('x', true)
  await f.a.commit('y')
  expect(f.history.canRedo).toBe(false)
  expect(await f.history.move('undo')).toBe(true)
  expect(f.a.snapshot().source).toBe('x')
  expect(await f.history.move('redo')).toBe(true)
  expect(f.a.snapshot().source).toBe('y')
})

it('reports all publication and view-restoration failures after every member cursor moves', async () => {
  const f = await fixture()
  const publishA = f.a.publishSource
  const publishB = f.b.publishSource
  vi.spyOn(f.a, 'publishSource').mockImplementationOnce(async () => {
    await publishA()
    throw new Error('overlay A')
  })
  vi.spyOn(f.b, 'publishSource').mockImplementationOnce(async () => {
    await publishB()
    throw new Error('overlay B')
  })
  // Failed publication does not skip independent view restorers.
  const restored = vi.fn()
  f.transaction.restore.add(() => {
    throw new Error('view')
  })
  f.transaction.restore.add(restored)
  await expect(f.a.undo()).rejects.toMatchObject({
    errors: expect.arrayContaining([
      expect.objectContaining({ message: 'overlay A' }),
      expect.objectContaining({ message: 'overlay B' }),
      expect.objectContaining({ message: 'view' })
    ])
  })
  expect(restored).toHaveBeenCalledOnce()
  expect([f.a.source.value, f.b.source.value]).toEqual(['a', 'b'])
})

it('drains a grouped undo already admitted by every member when close begins', async () => {
  const f = await fixture()
  const reserve = f.b.reserveTransaction
  let closing: Promise<void>[] = []
  vi.spyOn(f.b, 'reserveTransaction').mockImplementationOnce(() => {
    const reservation = reserve()
    closing = [f.a.close!(), f.b.close!()]
    return reservation
  })
  expect(await f.a.undo()).toBe(true)
  await Promise.all(closing)
  expect([f.overlays.get('a'), f.overlays.get('b')]).toEqual(['a', 'b'])
})

it('settles a queued reservation when disposal skips its mutation slot', async () => {
  const f = await fixture()
  let finish!: () => void
  const editing = f.a.edit(
    () =>
      new Promise<string>(resolve => {
        finish = () => resolve('late')
      })
  )
  const reservation = f.a.reserveTransaction()
  f.a.dispose()
  finish()
  await editing
  await reservation.ready
  reservation.release()
  expect(f.a.canStageSource(f.a.revision.value)).toBe(false)
})

it('orders standalone dirty initial history before later edits in the same activation', async () => {
  const store = new EditorResourceRegistry()
  stores.push(store)
  const handles = ['a', 'b'].map(path =>
    store.acquire(path, () =>
      createDocumentResource({
        identity: path,
        initialSource: path,
        initialDirty: path === 'a'
      })
    )
  )
  const [a, b] = handles.map(handle => handle.resource)
  await Promise.all(handles.map(handle => handle.resource.flush()))
  await b!.commit('B', { allowInvalid: true })
  const history = resourceHistory(() => [a!, b!])
  expect(await history.move('undo')).toBe(true)
  expect([a!.source.value, b!.source.value]).toEqual(['a', 'b'])
  expect(a!.dirty.value).toBe(true)
  expect(await history.move('undo')).toBe(true)
  expect(a!.source.value).toBe('')
})
