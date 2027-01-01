// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { DomSurface } from './dom/domSurface'
import { Scene, type Theme } from './scene'
import { FRAME, Graph, SELECTED } from './graph'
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
  surface.setTheme({ kinds: [], pins: [], wires: [] } as unknown as Theme)
  surface.draw(scene)
  scene.x = 20
  surface.draw(scene)
  surface.draw(scene)
  // Once per picture: the first, and the one at the new place.
  expect(clearRect).toHaveBeenCalledTimes(2)
  surface.dispose()
})

it('finishes making cards after a pan within the same visible list', () => {
  const graph = new Graph()
  for (let i = 0; i < 22; i++) {
    const node = graph.addNode(0, 0)
    graph.setRowCount(node, 2)
    graph.sizeNode(node, 100, 60)
    graph.moveNode(node, i ? 1140 : 100, 100)
  }
  const scene = new Scene(graph)
  scene.width = 1000
  scene.height = 800
  const label = vi.fn(() => '')
  const surface = new DomSurface(graph, { ...NO_TEXTS, label })
  surface.resize(scene.width, scene.height, 1)
  surface.setTheme({ kinds: ['red'], pins: [], wires: [] } as unknown as Theme)
  expect(surface.draw(scene)).toBe(true)
  expect(surface.draw(scene)).toBe(false)
  scene.x = 50
  expect(surface.draw(scene)).toBe(false)
  expect(surface.element.querySelectorAll('.catena-card')).toHaveLength(1)
  scene.x = 150
  expect(surface.draw(scene)).toBe(true)
  expect(surface.draw(scene)).toBe(false)
  expect(surface.element.querySelectorAll('.catena-card')).toHaveLength(22)
  expect(label).toHaveBeenCalledTimes(44)
  surface.dispose()
})

it('does not make a DOM surface when the GPU is ready before the next frame', async () => {
  const { surface } = offerGpu()
  const dom = vi.spyOn(DomSurface.prototype, 'draw')
  view.measure()
  expect(await view.useGpu()).toBe(true)
  expect(view.element.firstChild).toBe(surface.element)
  expect(dom).not.toHaveBeenCalled()
})

it('draws far cards on the canvas in the colors of their state, and tells screen readers the names', () => {
  let count = 0
  const filled: [string, number][] = []
  const context = {
    canvas: { width: 400, height: 400 },
    fillStyle: '',
    measureText: () => ({ width: 10 }),
    beginPath: () => (count = 0),
    rect: () => count++,
    fill: () => filled.push([context.fillStyle, count]),
    ...Object.fromEntries(
      ['setTransform', 'clearRect', 'fillRect', 'fillText', 'setLineDash', 'stroke'].map(name => [
        name,
        vi.fn()
      ])
    ),
    createPattern: () => null
  }
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(
    context as unknown as CanvasRenderingContext2D
  )
  const graph = new Graph()
  const add = (flags: number) => {
    const node = graph.addNode(0, flags)
    graph.setRowCount(node, 1)
    graph.sizeNode(node, 200, 100)
    return node
  }
  add(FRAME)
  add(0)
  const found = add(0)
  const scene = new Scene(graph)
  scene.width = scene.height = 400
  scene.scale = 0.1
  const texts = { label: (row: number) => `name ${row}`, detail: () => '' }
  const surface = new DomSurface(graph, texts)
  surface.resize(400, 400, 1)
  const colors = { border: 'line', accent: 'found', card: 'card', header: 'head' }
  surface.setTheme({
    ...colors,
    kinds: ['kind'],
    wires: [],
    pins: [],
    dashed: []
  } as unknown as Theme)
  surface.draw(scene)
  expect(filled).toContainEqual(['line', 2])
  expect(filled.some(([color]) => color === 'found')).toBe(false)
  filled.length = 0
  graph.setFlag(found, SELECTED, true)
  surface.draw(scene)
  const order = filled.map(([color]) => color)
  expect(order.indexOf('found')).toBeGreaterThan(order.indexOf('line'))
  expect(surface.element.querySelectorAll('.catena-card')).toHaveLength(0)
  expect(surface.element.querySelector('canvas')!.innerText.trim()).toBe('name 0')
  surface.dispose()
})
