import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { bindOrbit, type FrameLoop, frameLoop, scrollGestures } from './orbit'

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

// The deltas are what the web view of the Mac app sends.
it('orbits, pans and zooms with two fingers on a trackpad, and zooms with a wheel', () => {
  const canvas = Object.assign(new EventTarget(), { style: { touchAction: '' }, clientHeight: 100 })
  const actions = { enabled: true, rotate: vi.fn(), pan: vi.fn(), zoom: vi.fn() }
  const { dispose } = bindOrbit(canvas as unknown as HTMLCanvasElement, actions)
  let timeStamp = 0
  const scroll = (deltaX: number, deltaY: number, wheelDeltaY: number, more = {}, after = 1000) => {
    const event = new Event('wheel', { cancelable: true })
    Object.defineProperty(event, 'timeStamp', { value: (timeStamp += after) })
    canvas.dispatchEvent(
      Object.assign(event, {
        deltaX,
        deltaY,
        deltaMode: 0,
        ctrlKey: false,
        wheelDeltaY,
        wheelDeltaX: 0,
        ...more
      })
    )
    expect(event.defaultPrevented).toBe(true)
  }
  scroll(0, 5, -15)
  expect(actions.rotate.mock.lastCall![1]).toBeCloseTo(-0.1 * Math.PI)
  scroll(5, 0, 0, { wheelDeltaX: -15 })
  expect(actions.rotate.mock.lastCall![0]).toBeCloseTo(0.1 * Math.PI)
  scroll(10, 5, -15, { shiftKey: true })
  expect(actions.pan).toHaveBeenLastCalledWith(-0.1, -0.05)
  // It coasts on after the fingers and Shift are lifted, past the distance of a notch.
  scroll(0, 40, -120, {}, 16)
  expect(actions.pan).toHaveBeenLastCalledWith(-0, -0.4)
  expect(actions.zoom).not.toHaveBeenCalled()
  scroll(0, -10, 30, { ctrlKey: true })
  expect(actions.zoom).toHaveBeenLastCalledWith(Math.exp(-0.1))
  // A scroll right after a pinch no longer zooms.
  scroll(0, 5, -15, {}, 50)
  expect(actions.zoom).toHaveBeenCalledOnce()
  scroll(0, 100, -120)
  expect(actions.zoom).toHaveBeenLastCalledWith(Math.exp(0.1))
  expect(actions.rotate).toHaveBeenCalledTimes(3)
  dispose()
})
it('knows the accelerated notches of a mouse in WebKit on a Mac', () => {
  vi.stubGlobal('GestureEvent', class {})
  const notch = {
    deltaX: 0,
    deltaY: -3.9996337890625,
    deltaMode: 0,
    ctrlKey: false,
    wheelDeltaY: 11
  }
  expect(scrollGestures()({ ...notch, timeStamp: 0 }).source).toBe('wheel')
  expect(scrollGestures()({ ...notch, deltaY: -4, wheelDeltaY: 12, timeStamp: 0 }).source).toBe(
    'touch'
  )
})
