import { afterEach, expect, it, vi } from 'vite-plus/test'
import { SharedGlView } from './sharedGl'

afterEach(() => vi.unstubAllGlobals())

it('shares only compatible targets, presents at each output size and releases the last lease', () => {
  const loseContext = vi.fn()
  const createElement = () => ({ getContext: () => ({ getExtension: () => ({ loseContext }) }) })
  vi.stubGlobal('document', { createElement })
  const drawImage = vi.fn()
  const output = (width: number) =>
    ({ width, height: 128, getContext: () => ({ drawImage }) }) as unknown as HTMLCanvasElement
  const a = new SharedGlView(output(100), true)
  const b = new SharedGlView(output(200), true)
  const c = new SharedGlView(output(200), false)
  const source = a.acquire()
  expect(b.acquire()).toBe(source)
  expect(a.acquire()).toBe(source)
  expect(c.acquire()).not.toBe(source)
  a.begin()
  expect(source.width).toBe(100)
  a.present()
  expect(drawImage).toHaveBeenCalledWith(source, 0, 0)
  b.begin()
  expect(source.width).toBe(200)
  a.dispose()
  a.dispose()
  expect(loseContext).not.toHaveBeenCalled()
  b.dispose()
  c.dispose()
  expect(loseContext).toHaveBeenCalledTimes(2)
})

it('leaves the output available for direct rendering when 2D is unavailable', () => {
  const output = { getContext: () => null } as unknown as HTMLCanvasElement
  const view = new SharedGlView(output, true)
  expect(view.acquire()).toBe(output)
  view.begin()
  view.present()
  view.dispose()
})
