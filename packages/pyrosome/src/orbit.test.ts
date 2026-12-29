import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { type FrameLoop, frameLoop } from './orbit'

let pending = new Map<number, FrameRequestCallback>()
let nextId = 1
/** Shows one frame, and with it runs what is waiting for it. */
function show(now: number) {
  const frames = [...pending.values()]
  pending = new Map()
  for (const frame of frames) frame(now)
}
beforeEach(() => {
  pending = new Map()
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
    pending.set(nextId, frame)
    return nextId++
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id))
})
afterEach(() => vi.unstubAllGlobals())

it('draws once per request, however often it is asked, and rests', () => {
  const draw = vi.fn(() => false)
  const loop = frameLoop(draw)
  expect(pending.size).toBe(0)
  loop.request()
  loop.request()
  show(1000)
  show(1016)
  expect(draw).toHaveBeenCalledExactlyOnceWith(0, 1000, false)
  expect(pending.size).toBe(0)
})
it('goes on while something moves and does not count a rest as time', () => {
  const moving = [true, true, false, false]
  const seconds: number[] = []
  const loop = frameLoop(delta => {
    seconds.push(delta)
    return moving.shift()!
  })
  loop.request()
  for (const now of [1000, 1010, 5000, 5010]) show(now)
  expect(seconds).toEqual([0, 0.01, 0.1])
  loop.request()
  show(9000)
  expect(seconds[3]).toBe(0)
})
it('keeps a change made while drawing', () => {
  let again = true
  const loop: FrameLoop = frameLoop(() => {
    if (again) loop.request()
    again = false
    return false
  })
  loop.request()
  show(1000)
  expect(pending.size).toBe(1)
  show(1010)
  expect(pending.size).toBe(0)
})
it('draws at once in place of the frame that was pending', () => {
  const draw = vi.fn(() => false)
  const loop = frameLoop(draw)
  loop.request()
  loop.now()
  show(1000)
  expect(draw).toHaveBeenCalledExactlyOnceWith(0, expect.any(Number), true)
})
it('never draws again once disposed, not even from within a frame', () => {
  const draw = vi.fn(() => {
    loop.dispose()
    return true
  })
  const loop = frameLoop(draw)
  loop.request()
  show(1000)
  loop.request()
  loop.now()
  expect(pending.size).toBe(0)
  expect(draw).toHaveBeenCalledOnce()
})
