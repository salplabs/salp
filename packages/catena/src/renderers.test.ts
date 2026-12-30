// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { DomSurface } from './dom/domSurface'
import { Scene, type Theme } from './scene'
import { Graph } from './graph'
import { createGpuSurface, type GpuSurface } from './gpu/gpuSurface'
import { GraphView } from './view'

vi.mock('./gpu/gpuSurface', () => ({ createGpuSurface: vi.fn() }))

const NO_TEXTS = { label: () => '', detail: () => '' }
let view: GraphView
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  view = new GraphView(new Graph(), NO_TEXTS, { legalTypes: () => 0, connect: () => {} })
})
afterEach(() => {
  view.dispose()
  vi.restoreAllMocks()
  vi.mocked(createGpuSurface).mockReset()
})

/** A GPU that can be taken away. */
function offerGpu(resize = () => {}) {
  const surface = {
    element: document.createElement('div'),
    onLost: undefined as (() => void) | undefined,
    resize,
    dispose: vi.fn()
  }
  vi.mocked(createGpuSurface).mockResolvedValueOnce(surface as unknown as GpuSurface)
  return { surface, lose: () => surface.onLost?.() }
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

it('moves the canvas with a stationary camera change inside the same visible list', () => {
  const clearRect = vi.fn()
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
    canvas: { width: 400, height: 400 },
    setTransform: vi.fn(),
    clearRect,
    fillRect: vi.fn(),
    createPattern: () => null
  } as unknown as CanvasRenderingContext2D)
  const scene = new Scene(new Graph())
  scene.width = scene.height = 400
  const surface = new DomSurface(scene.graph, NO_TEXTS)
  surface.resize(400, 400, 1)
  surface.setTheme({} as Theme)
  surface.draw(scene)
  scene.x = 20
  surface.draw(scene)
  surface.draw(scene)
  expect(clearRect).toHaveBeenCalledTimes(2)
  surface.dispose()
})
