import { expect, it, vi } from 'vitest'
import { createDocumentFrames, draftChange, parsePreviewChange } from './documentFrames'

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
