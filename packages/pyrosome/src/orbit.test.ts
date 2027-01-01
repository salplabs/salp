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
it('draws the last frame into all buffers of WebKit, after a view transition if there is one', async () => {
  vi.resetModules()
  vi.doMock('@salplabs/gpu', () => ({ BUFFERS: 3 }))
  const { frameLoop } = await import('./orbit')
  const page = { activeViewTransition: {} as object | null }
  vi.stubGlobal('document', page)
  const moving = [true, false]
  const draw = vi.fn((_seconds: number) => moving.shift() ?? false)
  const loop = frameLoop(draw)
  loop.request()
  for (let now = 1000; now < 1100; now += 10) show(now)
  expect(draw).toHaveBeenCalledTimes(10)
  page.activeViewTransition = null
  for (let now = 1100; now < 1200; now += 10) show(now)
  expect(draw).toHaveBeenCalledTimes(13)
  // The time stands still in the frames that are drawn again.
  expect(draw.mock.calls.slice(2).every(([seconds]) => seconds === 0)).toBe(true)
  loop.drawImmediately()
  loop.rest()
  expect(pending.size).toBe(0)
  vi.doUnmock('@salplabs/gpu')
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
  loop.drawImmediately()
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
  loop.drawImmediately()
  expect(pending.size).toBe(0)
  expect(draw).toHaveBeenCalledOnce()
})

// The deltas are what the web view of the Mac app sends.
it('orbits, pans and zooms with two fingers on a trackpad, and zooms with a wheel', () => {
  vi.stubGlobal('GestureEvent', class {})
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
  scroll(0, -2.370000123977661, 7, { ctrlKey: true })
  expect(actions.zoom).toHaveBeenLastCalledWith(Math.exp(-0.02370000123977661))
  // A scroll right after a pinch no longer zooms.
  scroll(0, 5, -15, {}, 50)
  expect(actions.zoom).toHaveBeenCalledOnce()
  scroll(0, 100, -120)
  expect(actions.zoom).toHaveBeenLastCalledWith(Math.exp(0.1))
  expect(actions.rotate).toHaveBeenCalledTimes(3)
  dispose()
})
it.each([
  // Measured in the web view of the Mac app.
  ['a trackpad', 'touch', { deltaY: 1, wheelDeltaY: -3 }, 'WebKit'],
  ['an accelerated notch', 'wheel', { deltaY: -3.9996337890625, wheelDeltaY: 11 }, 'WebKit'],
  ['a pinch', 'touch', { deltaY: -1.2300000190734863, wheelDeltaY: 3, ctrlKey: true }, 'WebKit'],
  // As in Chromium's source.
  ['a pinch', 'touch', { deltaY: -2.37, wheelDeltaY: 120, ctrlKey: true }],
  ['a touchpad on Windows', 'touch', { deltaY: 7.5, wheelDeltaY: -7 }],
  ['a notch', 'wheel', { deltaY: 100, wheelDeltaY: -120 }],
  ['a notch with Ctrl', 'wheel', { deltaY: 100, wheelDeltaY: -120, ctrlKey: true }],
  ['a fast notch with Ctrl', 'wheel', { deltaY: -120, wheelDeltaY: 360, ctrlKey: true }],
  ['a notch on a page at 110%', 'wheel', { deltaY: 90.9, wheelDeltaY: -109 }],
  ['a notch on a Mac at 110%', 'wheel', { deltaY: 3.64, wheelDeltaY: -109 }],
  ['a quarter of a notch', 'wheel', { deltaY: 25, wheelDeltaY: -30 }]
] as const)('takes %s for a %s', (_, source, event, engine?: string) => {
  if (engine) vi.stubGlobal('GestureEvent', class {})
  const rest = { deltaX: 0, deltaMode: 0, ctrlKey: false, timeStamp: 0 }
  expect(scrollGestures()({ ...rest, ...event }).source).toBe(source)
})
