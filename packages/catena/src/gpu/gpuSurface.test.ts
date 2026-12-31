// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { Graph } from '../graph'
import { Scene, type Theme } from '../scene'
import type { Glyphs } from '../text'
import type { Atlas } from './atlas'
import { GpuSurface } from './gpuSurface'
import { Letters } from './letters'

const CARDS = 60
const LETTERS = 40
const GAP = 1000

type FakeBuffer = GPUBuffer & { data: Uint8Array }

/** A GPU that only remembers what is in its buffers. */
function fakeGpu() {
  const pass = new Proxy({}, { get: () => () => {} })
  const device = {
    createBuffer: ({ size }: { size: number }) => ({
      size,
      data: new Uint8Array(size),
      destroy() {}
    }),
    createTexture: ({ size: [width, height] }: { size: [number, number] }) => ({
      width,
      height,
      createView: () => ({}),
      destroy() {}
    }),
    createBindGroup: () => ({}),
    createSampler: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => pass,
      copyTextureToTexture() {},
      finish: () => ({})
    }),
    queue: {
      submit() {},
      writeTexture() {},
      writeBuffer(
        { data }: FakeBuffer,
        offset: number,
        source: Int32Array | ArrayBuffer,
        first = 0,
        count?: number
      ) {
        // Only the settings of the scene come as a plain buffer.
        if (source instanceof ArrayBuffer) return
        const { buffer, byteOffset, byteLength } = source.subarray(first, count && first + count)
        data.set(new Uint8Array(buffer, byteOffset, byteLength), offset)
      }
    }
  }
  const spareScreen = {
    canvas: document.createElement('canvas'),
    isFilled: true,
    isCurrent: true,
    fits: () => true,
    nextTexture: () => ({ createView: () => ({}) }),
    outdate() {},
    show() {},
    dispose() {}
  }
  const atlases: Atlas[] = []
  return { gpu: { device, spareScreen }, atlases, pipelines: [], surfaces: new Set() }
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('GPUBufferUsage', {})
  vi.stubGlobal('GPUTextureUsage', {})
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = () => ({
        fillRect() {},
        clearRect() {},
        fillText() {},
        getImageData: (_x: number, _y: number, width: number, height: number) => ({
          data: new Uint8ClampedArray(width * height * 4)
        })
      })
    }
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The name of a card, whose characters no other card has. */
const nameOf = (card: number) =>
  String.fromCharCode(...Array.from({ length: LETTERS }, (_, at) => 0x4e00 + card * LETTERS + at))

function openGraph(programs = fakeGpu()) {
  const graph = new Graph()
  for (let card = 0; card < CARDS; card++) {
    const node = graph.addNode(0, 0)
    graph.setRowCount(node, 1)
    graph.sizeNode(node, 400, 40)
    graph.moveNode(node, 0, card * GAP)
  }
  const surface = new GpuSurface(programs as never, graph, {
    label: row => nameOf(graph.nodeOfRow(row)),
    detail: () => ''
  })
  const scene = new Scene(graph)
  scene.width = scene.height = 1200
  scene.scale = 3
  surface.resize(1200, 1200, 2)
  surface.setTheme({ kinds: [], pins: [], wires: [], dashed: [], font: 'sans' } as unknown as Theme)
  return {
    surface,
    scene,
    /** Moves to a card, draws until nothing is missing, and returns the letters that nobody sees. */
    look(card: number, density = 2) {
      scene.y = card * GAP - 20
      surface.resize(1200, 1200, density)
      let frames = 1
      while (surface.draw(scene, frames > 1)) if (++frames > 100) throw new Error('It never ends.')
      const { glyphs, places } = programs.atlases.find(({ users }) => users)!
      const sizes = new Uint32Array((places.buffer as FakeBuffer).data.buffer)
      const isMissing = (letter: string) => !sizes[glyphOf(glyphs, letter) * 2 + 1]
      return [...nameOf(card)].filter(isMissing).length
    }
  }
}

/** Names of cards are bold. */
const glyphOf = (glyphs: Glyphs, letter: string) => glyphs.glyph(letter, 1)

it('shows every letter after the texture for them is full', () => {
  const { look } = openGraph()
  for (let card = 0; card < CARDS; card++) expect(look(card), `card ${card}`).toBe(0)
})

it('shows every letter in another density while the texture is full', () => {
  const { look } = openGraph()
  for (let card = 0; card < 19; card++) look(card)
  expect(look(19, 3)).toBe(0)
  expect(look(20, 1)).toBe(0)
})

it('shows every letter on a new GPU after the one with the full texture is lost', () => {
  const lost = openGraph()
  for (let card = 0; card < 19; card++) lost.look(card)
  lost.surface.dispose()
  expect(openGraph().look(19)).toBe(0)
})

it('comes to rest when even the letters in view do not fit', () => {
  const { look, scene } = openGraph()
  scene.height = CARDS * GAP * scene.scale
  expect(look(0)).toBe(0)
  const layout = vi.spyOn(Letters.prototype, 'change')
  expect(look(0)).toBe(0)
  // Nothing is new, so it does not start again.
  expect(layout).toHaveBeenCalledOnce()
})
