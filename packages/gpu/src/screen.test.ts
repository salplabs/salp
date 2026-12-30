// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vite-plus/test'
import type { Gpu } from './connection'

afterEach(() => {
  vi.restoreAllMocks()
  vi.doUnmock('./webKit')
  vi.resetModules()
})

async function createScreen(isWebKit: boolean) {
  vi.doMock('./webKit', () => ({ BUFFERS: isWebKit ? 3 : 0 }))
  const { Screen } = await import('./screen')
  const buffers = [{}, {}, {}]
  let frame = 0
  const context = { configure() {}, getCurrentTexture: () => buffers[frame % 3] }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never)
  const screen = new Screen({ device: {}, format: 'bgra8unorm' } as Gpu, 100, 100)
  const draw = () => {
    screen.nextTexture()
    frame++
  }
  return { screen, draw }
}

it('is current again once all buffers of WebKit have a new frame', async () => {
  const { screen, draw } = await createScreen(true)
  for (let index = 0; index < 3; index++) draw()
  expect(screen.isFilled).toBe(true)
  expect(screen.isCurrent).toBe(true)
  screen.outdate()
  // Two frames in the same task go to the same buffer.
  screen.nextTexture()
  draw()
  draw()
  expect(screen.isCurrent).toBe(false)
  expect(screen.isFilled).toBe(true)
  draw()
  expect(screen.isCurrent).toBe(true)
})

it('counts new frames only after a view transition, which can drop them', async () => {
  const { screen, draw } = await createScreen(true)
  for (let index = 0; index < 3; index++) draw()
  screen.outdate()
  const transition = vi.fn(() => ({}) as ViewTransition | null)
  Object.defineProperty(document, 'activeViewTransition', { configurable: true, get: transition })
  for (let index = 0; index < 5; index++) draw()
  expect(screen.isCurrent).toBe(false)
  transition.mockReturnValue(null)
  for (let index = 0; index < 3; index++) draw()
  expect(screen.isCurrent).toBe(true)
  Reflect.deleteProperty(document, 'activeViewTransition')
})

it('is filled after a frame in every buffer, even if each frame changes something', async () => {
  const { screen, draw } = await createScreen(true)
  for (let index = 0; index < 3; index++) {
    expect(screen.isFilled).toBe(false)
    screen.outdate()
    draw()
  }
  expect(screen.isFilled).toBe(true)
  expect(screen.isCurrent).toBe(false)
})

it('needs no more frames in other browsers', async () => {
  const { screen } = await createScreen(false)
  screen.outdate()
  expect(screen.isCurrent).toBe(true)
})
