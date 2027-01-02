import { Text } from '@salplabs/pegea/document'
import { afterEach, expect, it, vi } from 'vitest'
import {
  ResourceTransactions,
  resourceHistory,
  type TransactionResource
} from '@salplabs/ide-core/workspace'
import { useToast } from '~/shell/notifications/useToast'
import { createDocumentResource } from './documentResource'
import { EditorResourceRegistry } from './editorResourceStore'
import { commitDocumentTransaction } from './resourceCollection'

const stores: EditorResourceRegistry[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.clear()
  useToast().clear()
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
        file: { path },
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

it('leaves out a file with newer edits, which keeps its part as a step of its own', async () => {
  const f = await fixture()
  await f.b.commit('newer', { allowInvalid: true })
  expect(await f.a.undo()).toBe(true)
  expect([f.a.source.value, f.b.source.value]).toEqual(['a', 'newer'])
  expect(useToast().snapshot()).toMatchObject([
    {
      title: 'Undo left out b',
      description: 'It has newer edits. Undo this change there as well.'
    }
  ])
  expect(await f.b.undo()).toBe(true)
  expect(await f.b.undo()).toBe(true)
  expect(await f.a.redo()).toBe(true)
  expect([f.a.source.value, f.b.source.value]).toEqual(['A', 'b'])
})

it('undoes a step without the file whose changes were discarded', async () => {
  const f = await fixture()
  f.a.markClean()
  await f.b.load('b')
  expect(await f.a.undo()).toBe(true)
  expect(await f.a.redo()).toBe(true)
  expect([f.a.source.value, f.b.source.value]).toEqual(['A', 'b'])
  expect(useToast().snapshot()).toEqual([])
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
  await f.a.load('disk')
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

it('tells each file once when an edit replaces an undone step of many files', () => {
  const left = vi.fn()
  const transactions = new ResourceTransactions({ left })
  const step = transactions.create()
  const files = Array.from({ length: 50 }, () => {
    const file = {
      dropTransaction: vi.fn(() => transactions.leave(step, file, 'redo'))
    } as unknown as TransactionResource
    step.members.add(file)
    return file
  })
  transactions.leave(step, files[0]!, 'redo')
  expect(files[0]!.dropTransaction).not.toHaveBeenCalled()
  for (const file of files.slice(1)) expect(file.dropTransaction).toHaveBeenCalledOnce()
  expect(left).toHaveBeenCalledOnce()
})

it('undoes and redoes all other edits after one file has dropped a shared step', async () => {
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

  const seen = []
  for (const direction of ['undo', 'redo'] as const)
    while (await history.move(direction)) seen.push(sources())
  expect(seen).toEqual([
    'x b+ c+ d+',
    'x b c+ d',
    'x b c d',
    'x b c+ d',
    'x b+ c+ d+',
    'x b++ c+ d+'
  ])
})

it('redoes a later edit of a file that has dropped an undone shared step', async () => {
  const f = await fixture()
  for (const file of [f.a, f.b]) file.markClean()
  expect(await f.a.undo()).toBe(true)
  await f.a.load('x')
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
