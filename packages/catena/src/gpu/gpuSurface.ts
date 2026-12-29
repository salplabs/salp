import {
  connected,
  connectGpu,
  returnScreen,
  takeScreen,
  type Gpu,
  type Screen
} from '@salpland/gpu'
import { type Changes, FRAME, type Graph, NONE } from '../graph'
import { Visible } from '../geometry'
import { FONT_SIZE, HEADERS_SCALE, type Scene, type Surface, type Theme } from '../scene'
import type { SlotSet } from '../slots'
import { Glyphs } from '../text'
import { Atlas } from './atlas'
import { Letters } from './letters'
import {
  CARD,
  COLORS,
  GLYPH,
  KINDS,
  PINS,
  SCENE_SIZE,
  SETTINGS,
  SHADER,
  WIRE_STEPS,
  WIRES
} from './shader'

const DEPTH_FORMAT = 'depth32float'
/** Sizes of the text that are kept, so that zooming back and forth is free. */
const MOST_ATLASES = 4
/** Glyphs that are out of sight cost the GPU less than another call to draw. */
const LARGEST_GAP = 3000
/** With more changed places than this, one large upload is cheaper than many small ones. */
const MOST_UPLOADS = 64

interface Programs {
  readonly sceneLayout: GPUBindGroupLayout
  readonly glyphLayout: GPUBindGroupLayout
  readonly grid: GPURenderPipeline
  readonly cards: GPURenderPipeline
  readonly pins: GPURenderPipeline
  readonly wires: GPURenderPipeline
  readonly loose: GPURenderPipeline
  readonly letters: GPURenderPipeline
  readonly marquee: GPURenderPipeline
  readonly sampler: GPUSampler
  /** All that draw with it, which hear of it when the connection is lost. */
  readonly surfaces: Set<GpuSurface>
}

const programs = new WeakMap<GPUDevice, Promise<Programs>>()

/** A surface that the GPU draws, or null where that is not possible. */
export async function createGpuSurface(graph: Graph): Promise<GpuSurface | null> {
  const gpu = await connectGpu()
  if (!gpu) return null
  let ready = programs.get(gpu.device)
  if (!ready) programs.set(gpu.device, (ready = compile(gpu)))
  const compiled = await ready
  return connected === gpu ? new GpuSurface(gpu, compiled, graph) : null
}

async function compile({ device, format }: Gpu): Promise<Programs> {
  const module = device.createShaderModule({ code: SHADER })
  const { VERTEX, FRAGMENT } = GPUShaderStage
  const storage = (binding: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility: VERTEX,
    buffer: { type: 'read-only-storage' }
  })
  const sceneLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: VERTEX | FRAGMENT, buffer: {} },
      storage(1),
      storage(2),
      storage(3),
      storage(4)
    ]
  })
  const glyphLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: FRAGMENT, texture: {} },
      { binding: 1, visibility: FRAGMENT, sampler: {} },
      storage(2)
    ]
  })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [sceneLayout] })
  const letterLayout = device.createPipelineLayout({ bindGroupLayouts: [sceneLayout, glyphLayout] })
  const blend = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } as const
  const create = (
    name: string,
    fragment: string,
    depth: 'write' | 'test' | 'ignore',
    attribute?: { format: GPUVertexFormat; stride: number }
  ) =>
    device.createRenderPipelineAsync({
      layout: name === 'letter' ? letterLayout : layout,
      vertex: {
        module,
        entryPoint: `${name}Vertex`,
        buffers: attribute
          ? [
              {
                arrayStride: attribute.stride,
                stepMode: 'instance',
                attributes: [{ shaderLocation: 0, offset: 0, format: attribute.format }]
              }
            ]
          : []
      },
      fragment: {
        module,
        entryPoint: `${fragment}Color`,
        targets: [{ format, blend: { color: blend, alpha: blend } }]
      },
      primitive: { topology: 'triangle-strip' },
      depthStencil: {
        format: DEPTH_FORMAT,
        depthWriteEnabled: depth === 'write',
        depthCompare: depth === 'ignore' ? 'always' : 'greater-equal'
      }
    })
  const [grid, cards, pins, wires, loose, letters, marquee] = await Promise.all([
    create('grid', 'grid', 'ignore'),
    create('card', 'card', 'write', { format: 'uint32', stride: 4 }),
    create('pin', 'pin', 'test'),
    create('wire', 'wire', 'ignore', { format: 'sint32x3', stride: 12 }),
    create('loose', 'wire', 'ignore'),
    create('letter', 'letter', 'test', { format: 'uint32x3', stride: GLYPH * 4 }),
    create('marquee', 'marquee', 'ignore')
  ])
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  const surfaces = new Set<GpuSurface>()
  // Only once, because the connection would hold on to every graph that listens to it by itself.
  void device.lost.then(() => {
    for (const surface of surfaces) surface.onLost?.()
  })
  return {
    sceneLayout,
    glyphLayout,
    grid,
    cards,
    pins,
    wires,
    loose,
    letters,
    marquee,
    sampler,
    surfaces
  }
}

/** A buffer of the GPU that follows an array of the graph. */
class Mirror {
  buffer: GPUBuffer
  #size: number

  constructor(
    private readonly device: GPUDevice,
    private readonly usage: number,
    size: number
  ) {
    this.#size = size
    this.buffer = this.#create()
  }

  #create(): GPUBuffer {
    return this.device.createBuffer({
      size: this.#size,
      usage: this.usage | GPUBufferUsage.COPY_DST
    })
  }

  /** Makes room for an array. Returns whether everything has to be uploaded again. */
  fit(data: Float32Array | Int32Array): boolean {
    if (data.byteLength <= this.#size) return false
    this.#size = data.byteLength
    this.buffer.destroy()
    this.buffer = this.#create()
    return true
  }

  /** Uploads `fields` numbers per slot, for the slots that changed. */
  send(
    data: Float32Array<ArrayBuffer> | Int32Array<ArrayBuffer>,
    slots: SlotSet,
    fields: number
  ): void {
    const { queue } = this.device
    const { list, count } = slots
    if (!count) return
    if (count > MOST_UPLOADS) {
      let first = list[0]!
      let last = first
      for (let at = 1; at < count; at++) {
        const slot = list[at]!
        if (slot < first) first = slot
        else if (slot > last) last = slot
      }
      queue.writeBuffer(
        this.buffer,
        first * fields * 4,
        data,
        first * fields,
        (last - first + 1) * fields
      )
      return
    }
    for (let at = 0; at < count; at++)
      queue.writeBuffer(this.buffer, list[at]! * fields * 4, data, list[at]! * fields, fields)
  }
}

export class GpuSurface implements Surface {
  readonly element = document.createElement('div')
  /** Called once the GPU is no longer there. */
  onLost: (() => void) | undefined

  readonly #device: GPUDevice
  readonly #changes: Changes
  #screen: Screen | undefined
  /** Stays below the new one until that has something to show. */
  #lastScreen: Screen | undefined
  #depth: GPUTexture | undefined
  #depthView: GPUTextureView | undefined
  #width = 0
  #height = 0
  #density = 1

  readonly #settings = new ArrayBuffer(SCENE_SIZE)
  readonly #floats = new Float32Array(this.#settings)
  readonly #ints = new Int32Array(this.#settings)
  readonly #uniform: GPUBuffer
  /** Boxes, looks, parents and rows, in the order of the shader. */
  readonly #tables: readonly Mirror[]
  readonly #visible: Mirror
  readonly #letters: Mirror
  #sceneGroup: GPUBindGroup | undefined

  readonly #list = new Visible()
  #glyphs: Glyphs | undefined
  #atlases: Atlas[] = []
  #atlas: Atlas | undefined
  #glyphGroup: GPUBindGroup | undefined
  #glyphRevision = -1

  readonly #texts: Letters

  readonly #attachment: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: [0, 0, 0, 0]
  }
  readonly #depthAttachment: GPURenderPassDepthStencilAttachment = {
    view: undefined as unknown as GPUTextureView,
    depthLoadOp: 'clear',
    depthClearValue: 0,
    depthStoreOp: 'discard'
  }
  readonly #pass: GPURenderPassDescriptor = {
    colorAttachments: [this.#attachment],
    depthStencilAttachment: this.#depthAttachment
  }
  readonly #commands: GPUCommandBuffer[] = []

  constructor(
    private readonly gpu: Gpu,
    private readonly programs: Programs,
    private readonly graph: Graph
  ) {
    const { device } = gpu
    this.#device = device
    programs.surfaces.add(this)
    this.#changes = graph.watch()
    this.element.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none'
    const { STORAGE, VERTEX, UNIFORM } = GPUBufferUsage
    this.#uniform = device.createBuffer({
      size: SCENE_SIZE,
      usage: UNIFORM | GPUBufferUsage.COPY_DST
    })
    this.#tables = [0, 1, 2, 3].map(() => new Mirror(device, STORAGE, 4096))
    this.#visible = new Mirror(device, VERTEX, 4096)
    this.#texts = new Letters(graph)
    this.#letters = new Mirror(device, VERTEX, this.#texts.data.byteLength)
  }

  setTheme(theme: Theme): void {
    const { card, header, border, text, muted, accent, warning, grid } = theme
    const colors = new Array<string>(COLORS).fill('#0000')
    const put = (first: number, some: readonly string[]) =>
      some.forEach((color, index) => (colors[first + index] = color))
    // In the order of the shader, from CARD to GRID.
    put(CARD, [card, header, border, text, muted, accent, warning, grid])
    put(KINDS, theme.kinds)
    put(PINS, theme.pins)
    put(WIRES, theme.wires)
    this.#floats.set(readColors(colors), SETTINGS)
    this.#ints[7] = theme.dashed.reduce(
      (bits, isDashed, style) => bits | (Number(isDashed) << style),
      0
    )
    this.#device.queue.writeBuffer(this.#uniform, SETTINGS * 4, this.#floats, SETTINGS)
    if (this.#glyphs?.family === theme.font) return
    this.readFont(theme.font)
  }

  /** Lays out all texts again, because the font changed. */
  readFont(family = this.#glyphs?.family): void {
    if (!family) return
    const first = !this.#glyphs
    this.#glyphs = new Glyphs(family)
    if (first) return
    for (const atlas of this.#atlases) atlas.dispose()
    this.#atlases = []
    this.#atlas = undefined
    const { order, nodeCount } = this.graph
    for (let at = 0; at < nodeCount; at++) this.#changes.contents.add(order[at]!)
  }

  resize(width: number, height: number, density: number): void {
    this.#density = density
    this.#width = Math.max(1, Math.round(width * density))
    this.#height = Math.max(1, Math.round(height * density))
    if (this.#screen?.fits(this.#width, this.#height)) {
      this.#sizeCanvas()
      return
    }
    if (this.#lastScreen) this.#screen?.dispose()
    else this.#lastScreen = this.#screen
    const screen = (this.#screen = takeScreen(this.gpu, this.#width, this.#height))
    const { canvas } = screen
    this.#sizeCanvas()
    this.element.append(canvas)
    this.#depth?.destroy()
    this.#depth = this.#device.createTexture({
      size: [canvas.width, canvas.height],
      format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    })
    this.#depthView = this.#depth.createView()
  }

  #sizeCanvas(): void {
    const { canvas } = this.#screen!
    canvas.style.width = `${canvas.width / this.#density}px`
    canvas.style.height = `${canvas.height / this.#density}px`
  }

  draw(scene: Scene): boolean {
    const { programs } = this
    const screen = this.#screen
    const glyphs = this.#glyphs
    const device = this.#device
    if (!screen || !glyphs) return false
    const count = this.#cull(scene)
    this.#texts.change(this.#changes.contents)
    this.#texts.layout(this.#list.data, this.#lettersEnd(count, scene.scale), glyphs)
    this.#upload()
    const isSharp = this.#pickAtlas(scene, glyphs)
    this.#writeSettings(scene, isSharp)

    const encoder = device.createCommandEncoder()
    const texture = screen.nextTexture()
    this.#attachment.view = texture.createView()
    this.#depthAttachment.view = this.#depthView!
    const pass = encoder.beginRenderPass(this.#pass)
    pass.setViewport(0, 0, this.#width, this.#height, 0, 1)
    pass.setBindGroup(0, this.#sceneGroup!)
    pass.setPipeline(programs.grid)
    pass.draw(4)
    pass.setPipeline(programs.cards)
    pass.setVertexBuffer(0, this.#visible.buffer)
    const frames = this.#shownFrames
    if (frames) pass.draw(4, frames)
    if (this.#list.end > count) {
      pass.setPipeline(programs.wires)
      pass.setVertexBuffer(0, this.#visible.buffer, count * 4)
      pass.draw((WIRE_STEPS + 1) * 2, (this.#list.end - count) / 3)
    }
    if (count > frames) {
      pass.setPipeline(programs.cards)
      pass.setVertexBuffer(0, this.#visible.buffer)
      pass.draw(4, count - frames, 0, frames)
    }
    pass.setPipeline(programs.pins)
    if (scene.scale > 0.2) this.#drawPins(pass, count)
    pass.setPipeline(programs.letters)
    pass.setBindGroup(1, this.#glyphGroup!)
    pass.setVertexBuffer(0, this.#letters.buffer)
    this.#drawLetters(pass, count, scene.scale)
    if (scene.wirePin !== NONE) {
      pass.setPipeline(programs.loose)
      pass.draw((WIRE_STEPS + 1) * 2)
    }
    if (scene.right > scene.left) {
      pass.setPipeline(programs.marquee)
      pass.draw(4)
    }
    pass.end()
    this.#commands[0] = encoder.finish()
    device.queue.submit(this.#commands)
    this.#changes.clear()
    if (screen.isFilled) {
      this.#lastScreen?.dispose()
      this.#lastScreen = undefined
      screen.show()
    }
    return !screen.isFilled || !this.#atlas!.isComplete || !(isSharp || scene.isMoving)
  }

  dispose(): void {
    this.programs.surfaces.delete(this)
    this.graph.unwatch(this.#changes)
    if (this.#screen) returnScreen(this.gpu, this.#screen)
    this.#lastScreen?.dispose()
    this.#depth?.destroy()
    this.#uniform.destroy()
    for (const mirror of [...this.#tables, this.#visible, this.#letters]) mirror.buffer.destroy()
    for (const atlas of this.#atlases) atlas.dispose()
    this.element.remove()
  }

  #shownFrames = 0

  #cull(scene: Scene): number {
    const { graph } = this
    const list = this.#list
    if (list.update(scene, this.#changes)) {
      let frames = 0
      while (frames < list.count && graph.look[list.data[frames]! * 2]! & FRAME) frames++
      this.#shownFrames = frames
      this.#visible.fit(list.data)
      if (list.end) this.#device.queue.writeBuffer(this.#visible.buffer, 0, list.data, 0, list.end)
    }
    return list.count
  }

  /** One bit per band of row slots. Emit disjoint runs in pin order, even after raises. */
  #drawPins(pass: GPURenderPassEncoder, count: number): void {
    const { graph } = this
    const shown = this.#list.data
    const { firstRow, rowCount, rowEnd } = graph
    const span = Math.ceil(rowEnd / 32)
    let bands = 0
    for (let at = 0; at < count; at++) {
      const node = shown[at]!
      const first = firstRow[node]!
      const end = first + rowCount[node]!
      for (let band = Math.floor(first / span); band * span < end; band++) bands |= 1 << band
    }
    while (bands) {
      const start = 31 - Math.clz32(bands & -bands)
      let end = start
      do {
        bands &= bands - 1
        end++
      } while (end < 32 && bands & (1 << end))
      pass.draw(4, (Math.min(end * span, rowEnd) - start * span) * 2, 0, start * span * 2)
    }
  }

  #upload(): void {
    const { graph } = this
    const changes = this.#changes
    const tables = this.#tables
    const { nodes } = changes
    const { queue } = this.#device
    const arrays = [graph.box, graph.look, graph.parent, graph.row] as const
    let isNew = !this.#sceneGroup
    for (let at = 0; at < 4; at++) isNew = tables[at]!.fit(arrays[at]!) || isNew
    if (isNew) {
      tables.forEach(({ buffer }, at) => queue.writeBuffer(buffer, 0, arrays[at]!))
      this.#sceneGroup = this.#device.createBindGroup({
        layout: this.programs.sceneLayout,
        entries: [this.#uniform, ...tables.map(({ buffer }) => buffer)].map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }))
      })
    } else {
      const [boxes, looks, parents, rows] = tables as [Mirror, Mirror, Mirror, Mirror]
      boxes.send(graph.box, nodes, 4)
      looks.send(graph.look, nodes, 2)
      if (changes.order) parents.send(graph.parent, nodes, 1)
      rows.send(graph.row, changes.rows, 2)
    }
    const { data, changed } = this.#texts
    if (this.#letters.fit(data)) queue.writeBuffer(this.#letters.buffer, 0, data)
    else
      for (let at = 0; at < changed.length; at += 2) {
        const first = changed[at]! * GLYPH
        const size = changed[at + 1]! * GLYPH - first
        queue.writeBuffer(this.#letters.buffer, first * 4, data, first, size)
      }
    changed.length = 0
  }

  /** Returns whether the glyphs are in the size that they are shown in. */
  #pickAtlas(scene: Scene, glyphs: Glyphs): boolean {
    const wanted = Math.round(Math.max(scene.scale, 0.5) * this.#density * FONT_SIZE * 2) / 2
    const size = Math.min(wanted, 128)
    let next = this.#atlases.find(atlas => atlas.size === size)
    const current = this.#atlas
    // While the camera moves, glyphs in a similar size are good enough.
    const isUsable = current && size < current.size * 1.6 && size > current.size * 0.45
    if (!next && !(scene.isMoving && isUsable)) {
      next = new Atlas(this.#device, glyphs, size)
      this.#atlases.push(next)
    }
    next?.fill(!current)
    if (current && current !== next && !current.isComplete) current.fill(true)
    if (next?.isComplete) this.#atlas = next
    this.#atlas ??= next!
    const atlas = this.#atlas
    if (this.#atlases.length > MOST_ATLASES) {
      const old = this.#atlases.findIndex(other => other !== atlas && other !== next)
      this.#atlases.splice(old, 1)[0]!.dispose()
    }
    if (atlas !== current || atlas.revision !== this.#glyphRevision) {
      this.#glyphRevision = atlas.revision
      this.#glyphGroup = this.#device.createBindGroup({
        layout: this.programs.glyphLayout,
        entries: [
          { binding: 0, resource: atlas.texture.createView() },
          { binding: 1, resource: this.programs.sampler },
          { binding: 2, resource: { buffer: atlas.places } }
        ]
      })
    }
    return atlas.size === size
  }

  #writeSettings(scene: Scene, isSharp: boolean): void {
    const { graph } = this
    const floats = this.#floats
    const ints = this.#ints
    const density = this.#density
    const atlas = this.#atlas
    const scale = scene.scale * density
    floats[0] = this.#width
    floats[1] = this.#height
    floats[2] = scene.x
    floats[3] = scene.y
    floats[4] = scale
    floats[5] = density
    const isStill = isSharp && !scene.isMoving && scene.scale >= 0.5
    floats[6] = isStill ? 1 : 0
    ints[8] = scene.hoveredNode
    ints[9] = scene.hoveredPin
    ints[10] = scene.hoveredWire
    ints[11] = scene.selectedWire
    ints[12] = scene.wirePin
    ints[13] = scene.wireTarget
    floats[14] = scene.wireX
    floats[15] = scene.wireY
    ints[16] = scene.legalTypes
    floats[17] = isStill ? 1 : (scale * FONT_SIZE) / atlas!.size
    floats[18] = atlas!.ascent * atlas!.size
    ints[19] = PINS + (scene.wirePin === NONE ? 0 : graph.pinType(scene.wirePin))
    floats[20] = scene.left
    floats[21] = scene.top
    floats[22] = scene.right
    floats[23] = scene.bottom
    const { selectedRow } = scene
    ints[24] = selectedRow === NONE ? NONE : graph.nodeOfRow(selectedRow)
    ints[25] = selectedRow === NONE ? NONE : graph.indexOfRow(selectedRow)
    ints[26] = scene.movedWire
    this.#device.queue.writeBuffer(this.#uniform, 0, this.#settings, 0, SETTINGS * 4)
  }

  /** From far away, only the names of frames are shown, and frames come first. */
  #lettersEnd(count: number, scale: number): number {
    return scale < HEADERS_SCALE ? this.#shownFrames : count
  }

  /** One call to draw for all visible nodes whose glyphs are close to each other in memory. */
  #drawLetters(pass: GPURenderPassEncoder, count: number, scale: number): void {
    const shown = this.#list.data
    const { first: firstLetter, count: letterCount } = this.#texts
    const end = this.#lettersEnd(count, scale)
    // Nodes that were added together are next to each other, so sorting is not worth it.
    let start = 0
    let stop = 0
    for (let at = 0; at < end; at++) {
      const node = shown[at]!
      const size = letterCount[node]!
      if (!size) continue
      const first = firstLetter[node]!
      if (stop && first >= start && first - stop < LARGEST_GAP) stop = Math.max(stop, first + size)
      else {
        if (stop) pass.draw(4, stop - start, 0, start)
        start = first
        stop = first + size
      }
    }
    if (stop) pass.draw(4, stop - start, 0, start)
  }
}

/** Any CSS colors, multiplied with their opacity as the GPU blends them. */
function readColors(colors: readonly string[]): Float32Array {
  // One pixel each, because reading them back takes longer than drawing them.
  const canvas = document.createElement('canvas')
  canvas.width = colors.length
  canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })!
  colors.forEach((color, index) => {
    context.fillStyle = color
    context.fillRect(index, 0, 1, 1)
  })
  const { data } = context.getImageData(0, 0, colors.length, 1)
  return Float32Array.from(data, (value, at) =>
    at % 4 === 3 ? value / 255 : (value * data[at | 3]!) / 65025
  )
}
