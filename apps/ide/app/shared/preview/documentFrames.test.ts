import { expect, it, vi } from 'vitest'
import {
  createDocumentFrames,
  createDraftReader,
  draftChange,
  parsePreviewChange
} from './documentFrames'

it('coalesces independent documents and skips stale overlays without reading on admission', () => {
  let revision = 0
  const a = { snapshot: vi.fn(() => ({ revision, source: String(revision) })) }
  const b = { snapshot: vi.fn(() => ({ revision: 1, source: 'other' })) }
  const publish = vi.fn()
  const request = vi.fn((_cb: FrameRequestCallback) => 0)
  const frames = createDocumentFrames(path => (path === 'a' ? a : b), publish, request)
  frames.edit('a', a)
  frames.edit('b', b)
  revision++
  frames.edit('a', a)
  expect(request).toHaveBeenCalledTimes(1)
  expect(a.snapshot).not.toHaveBeenCalled()
  request.mock.calls[0]![0](1)
  expect(publish.mock.calls).toEqual([
    ['a', { revision: 1, source: '1' }],
    ['b', { revision: 1, source: 'other' }]
  ])
  expect(frames.queueOverlay('a')).toBe(true)
  expect(request).toHaveBeenCalledOnce()
  revision++
  expect(frames.queueOverlay('a')).toBe(true)
  frames.edit('a', a)
  expect(frames.queueOverlay('a')).toBe(true)
  request.mock.calls[1]![0](2)
  expect(publish).toHaveBeenCalledTimes(3)
  expect(publish).toHaveBeenLastCalledWith('a', { revision: 2, source: '2' })
})

it('drops detached resources and cancels work on project retirement', () => {
  const snapshot = vi.fn(() => ({ revision: 1, source: 'a' }))
  const request = vi.fn((_cb: FrameRequestCallback) => 9)
  const cancel = vi.fn()
  const frames = createDocumentFrames(() => undefined, vi.fn(), request, cancel)
  expect(frames.queueOverlay('a')).toBe(false)
  frames.edit('a', { snapshot })
  request.mock.calls[0]![0](1)
  expect(snapshot).not.toHaveBeenCalled()
  frames.edit('a', { snapshot })
  frames.clear()
  expect(cancel).toHaveBeenCalledWith(9)
})

it('shares a lazy snapshot and one parse across consumers of a draft', async () => {
  const read = vi.fn(() => '{}')
  const parseJsonc = vi.fn(async () => ({}))
  const change = draftChange(
    'a.json',
    1,
    {
      revision: 3,
      get source() {
        return read()
      }
    },
    () => 'unknown',
    parseJsonc
  )
  expect(change.path).toBe('a.json')
  expect(read).not.toHaveBeenCalled()
  const a = parsePreviewChange(change, change.content as string, { parseJsonc })
  const b = parsePreviewChange(change, change.content as string, { parseJsonc })
  expect(await a).toBe(await b)
  expect(read).toHaveBeenCalledOnce()
  expect(parseJsonc).toHaveBeenCalledOnce()
})

it('defers reentrant edits to the next frame', () => {
  let revision = 0
  const doc = { snapshot: () => ({ revision, source: '' }) }
  const request = vi.fn((_cb: FrameRequestCallback) => 0)
  const publish = vi.fn(() => {
    if (!revision++) frames.edit('a', doc)
  })
  const frames = createDocumentFrames(() => doc, publish, request)
  frames.edit('a', doc)
  request.mock.calls[0]![0](1)
  expect(publish).toHaveBeenCalledOnce()
  request.mock.calls[1]![0](2)
  expect(publish).toHaveBeenCalledTimes(2)
})

it('shares intact JSON branches through single, coalesced, invalid and out-of-order drafts', async () => {
  const read = createDraftReader()
  const doc = { snapshot: () => ({ revision: 0, source: '' }) }
  const draft = (
    revision: number,
    source: string,
    sourceEdit?: { base?: number; from: number; to: number; added: number }
  ) => read(doc, { revision, source, sourceEdit }) as Promise<{ a: number[]; b: number[] }>
  const before = await draft(1, '{"a":[1],"b":[2]}')
  const next = await draft(2, '{"a":[4],"b":[2]}', { from: 6, to: 7, added: 1 })
  expect(next.b).toBe(before.b)
  expect(next.a).toEqual([4])
  await expect(draft(3, '{"a":[-],"b":[2]}', { from: 6, to: 7, added: 1 })).rejects.toThrow()
  const repaired = await draft(5, '{"a":[-12],"b":[2]}', { base: 3, from: 7, to: 7, added: 2 })
  expect(repaired.a).toEqual([-12])
  expect(repaired.b).toBe(before.b)
  expect((await draft(4, '{"a":[0],"b":[2]}')).a).toEqual([0])
  expect((await draft(6, '{"a":[-12],"b":[3]}', { from: 16, to: 17, added: 1 })).a).toBe(repaired.a)
  expect(before.a).toEqual([1])
})
