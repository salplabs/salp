import { expect, it, vi } from 'vite-plus/test'
import { WorkspaceMove, WorkspaceSources } from './workspaceSources'

it('isolates captured bytes from caller mutation and preserves path case', () => {
  const overlays = new WorkspaceSources()
  const bytes = new Uint8Array([255])
  overlays.set('./RP\\a.png', bytes)
  overlays.set('RP/A.png', new Uint8Array([1]))
  bytes[0] = 0
  const capture = overlays.capture()
  expect(capture).toHaveLength(2)
  expect(capture[0]).toMatchObject({ path: 'RP/a.png', kind: 'binary-overlay' })
  expect(capture[0]).toMatchObject({ bytes: expect.any(Uint8Array) })
  expect([...(capture[0] as { bytes: Uint8Array }).bytes]).toEqual([255])
  expect([...(capture[1] as { bytes: Uint8Array }).bytes]).toEqual([1])
  const changed = capture[0] as { bytes: Uint8Array }
  changed.bytes[0] = 2
  expect([...(overlays.capture()[0] as { bytes: Uint8Array }).bytes]).toEqual([255])
  overlays.delete('./RP\\a.png')
  expect(overlays.capture()).toHaveLength(1)
})

it('isolates equal paths and disposal across project source owners', async () => {
  const first = new WorkspaceSources()
  const second = new WorkspaceSources()
  const notify = vi.fn()
  second.subscribe('RP/a.png', notify)
  first.set('RP/a.png', new Uint8Array([1]))
  second.set('RP/a.png', new Uint8Array([2]))
  first.dispose()
  first.setDocument('RP/a.png', new Uint8Array([3]))
  expect(first.getBytes('RP/a.png')).toBeNull()
  expect(second.getBytes('RP/a.png')).toEqual(new Uint8Array([2]))
  expect(notify).toHaveBeenCalledOnce()
  expect(second.capture()).toHaveLength(1)
})

it('reads the newest live source if an edit arrives while reading disk', async () => {
  const owner = new WorkspaceSources()
  let finish!: (value: Uint8Array) => void
  const read = owner.readBytes(
    'a.png',
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  owner.set('a.png', new Uint8Array([2]))
  finish(new Uint8Array([1]))
  await expect(read).resolves.toEqual(new Uint8Array([2]))
  owner.setDocument('a.png', new Uint8Array([2]), false)
  expect(owner.capture()).toEqual([])
  expect(owner.getBytes('a.png')).toEqual(new Uint8Array([2]))
})

it('rejects disk results after their owning project was disposed', async () => {
  const owner = new WorkspaceSources()
  let finish!: (value: Uint8Array) => void
  const read = owner.readBytes(
    'a.png',
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  owner.dispose()
  finish(new Uint8Array([1]))
  await expect(read).rejects.toThrow('closed')
})

it('invalidates clean disk caches recursively while preserving unsaved effective bytes', async () => {
  const source = new WorkspaceSources()
  const listener = vi.fn()
  source.setDocument('RP/a.png', new Uint8Array([1]))
  source.set('RP/b.png', new Uint8Array([2]))
  source.setDocument('RP2/a.png', new Uint8Array([3]))
  source.subscribe('RP/a.png', listener)
  source.invalidate('./RP\\')
  expect(listener).toHaveBeenCalledOnce()
  await expect(source.readBytes('RP/a.png', async () => new Uint8Array([4]))).resolves.toEqual(
    new Uint8Array([4])
  )
  expect(source.getBytes('RP/b.png')).toEqual(new Uint8Array([2]))
  expect(source.getBytes('RP2/a.png')).toEqual(new Uint8Array([3]))
  source.invalidate('')
  expect(source.getBytes('RP2/a.png')).toBeNull()
  expect(source.capture()).toEqual([
    { path: 'RP/b.png', kind: 'binary-overlay', bytes: new Uint8Array([2]) }
  ])
})

it('moves related sources once, preserving spelling and unrelated prefixes', () => {
  const sources = new WorkspaceSources()
  sources.set('a/x', new Uint8Array([1]))
  sources.set('data/a', new Uint8Array([2]))
  sources.set('ab/x', new Uint8Array([3]))
  sources.remap(new WorkspaceMove('./a', 'data/b', [['data/a', 'data/c']]))
  expect(sources.getBytes('data/b/x')).toEqual(new Uint8Array([1]))
  expect(sources.getBytes('data/c')).toEqual(new Uint8Array([2]))
  expect(sources.getBytes('ab/x')).toEqual(new Uint8Array([3]))
  expect(sources.has('data/a')).toBe(false)
})
