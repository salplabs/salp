import { afterEach, expect, it, vi } from 'vite-plus/test'
import { animate, springCurve } from './animate'

type Fake = {
  keyframes: PropertyIndexedKeyframes
  timing: KeyframeAnimationOptions
  onfinish: (() => void) | null
  cancel: ReturnType<typeof vi.fn>
  commitStyles: ReturnType<typeof vi.fn>
}
function fixture() {
  const started: Fake[] = []
  const element = document.createElement('div')
  element.animate = ((keyframes: PropertyIndexedKeyframes, timing: KeyframeAnimationOptions) => {
    const fake = { keyframes, timing, onfinish: null, cancel: vi.fn(), commitStyles: vi.fn() }
    started.push(fake)
    return fake
  }) as never
  vi.stubGlobal('CSS', { supports: () => true })
  return { element, started }
}
afterEach(() => vi.unstubAllGlobals())

it('runs one animation for the properties that share a timing, and keeps the last frame', async () => {
  const { element, started } = fixture()
  const playback = animate(
    element,
    { width: ['10px', '20px'], opacity: [0, 1], height: ['1px', '2px', '3px'] },
    {
      duration: 0.2,
      ease: [0.3, 0, 0.2, 1],
      height: { duration: 0.1, times: [0, 0.5, 1], ease: ['linear', 'easeIn'] }
    }
  )
  expect(started.map(({ keyframes }) => Object.keys(keyframes))).toEqual([
    ['height', 'offset', 'easing'],
    ['width', 'opacity']
  ])
  expect(started[0]!.keyframes.easing).toEqual(['linear', 'ease-in'])
  expect(started[1]!.timing).toMatchObject({
    duration: 200,
    easing: 'cubic-bezier(0.3, 0, 0.2, 1)'
  })
  started[0]!.onfinish!()
  expect(element.style.height).toBe('')
  started[1]!.onfinish!()
  await playback.finished
  expect(element.style.cssText).toBe('width: 20px; opacity: 1; height: 3px;')
  playback.stop()
  expect(started[0]!.commitStyles).not.toHaveBeenCalled()
})

it('freezes and settles when it is stopped, even on an element that is not rendered', async () => {
  const { element, started } = fixture()
  const playback = animate(element, { opacity: [0, 1] }, { duration: 0.2 })
  started[0]!.commitStyles.mockImplementation(() => {
    throw new Error('not rendered')
  })
  playback.stop()
  playback.stop()
  await playback.finished
  expect(started[0]!.commitStyles).toHaveBeenCalledTimes(1)
  expect(started[0]!.cancel).toHaveBeenCalledTimes(1)
  expect(started[0]!.onfinish).toBeNull()
  expect(element.style.opacity).toBe('')
})

it('springs past the end once and comes to rest there', () => {
  const curve = springCurve(0.12).slice('linear('.length, -1).split(',').map(Number)
  expect(curve[0]).toBe(0)
  expect(curve.at(-1)).toBe(1)
  expect(Math.max(...curve)).toBeGreaterThan(1)
  expect(Math.max(...curve)).toBeLessThan(1.02)
  expect(Math.abs(curve.at(-2)! - 1)).toBeLessThan(0.002)
})
