// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { Graph } from './graph'
import { createGpuSurface, type GpuSurface } from './gpu/gpuSurface'
import { GraphView } from './view'

vi.mock('./gpu/gpuSurface', () => ({ createGpuSurface: vi.fn() }))

let view: GraphView
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  view = new GraphView(new Graph(), { legalTypes: () => 0, connect: () => {} })
})
afterEach(() => {
  view.dispose()
  vi.restoreAllMocks()
  vi.mocked(createGpuSurface).mockReset()
})

/** A GPU that can be taken away. */
function offerGpu(resize = () => {}) {
  let lose = () => {}
  const surface = {
    element: document.createElement('div'),
    lost: new Promise<void>(resolve => (lose = resolve)),
    resize,
    dispose: vi.fn()
  }
  vi.mocked(createGpuSurface).mockResolvedValueOnce(surface as unknown as GpuSurface)
  return { surface, lose: () => lose() }
}

it('gives the graph back to the DOM when the user turns the GPU off', async () => {
  const { surface } = offerGpu()
  expect(await view.useGpu()).toBe(true)
  await view.useGpu(false)
  expect(view.isGpu).toBe(false)
  expect(surface.dispose).toHaveBeenCalledOnce()
})

it('does not start a GPU that was turned off while it got ready', async () => {
  const { surface } = offerGpu()
  const started = view.useGpu()
  void view.useGpu(false)
  expect(await started).toBe(false)
  expect(surface.dispose).toHaveBeenCalledOnce()
  expect(view.isGpu).toBe(false)
})

it('returns to the GPU after it was gone, unless it failed right away', async () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(0)
  const first = offerGpu()
  await view.useGpu()
  offerGpu()
  now.mockReturnValue(60_000)
  first.lose()
  await vi.waitFor(() => expect(view.isGpu).toBe(true))
  expect(createGpuSurface).toHaveBeenCalledTimes(2)

  await view.useGpu(false)
  const broken = offerGpu()
  await view.useGpu()
  broken.lose()
  await vi.waitFor(() => expect(view.isGpu).toBe(false))
  expect(createGpuSurface).toHaveBeenCalledTimes(3)
})

it('draws with the DOM when the GPU has no room for another canvas', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  offerGpu(() => {
    throw new Error('The page has no more room for the GPU')
  })
  expect(await view.useGpu()).toBe(false)
  expect(view.isGpu).toBe(false)
})
