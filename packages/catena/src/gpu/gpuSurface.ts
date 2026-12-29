import {
  connected,
  connectGpu,
  returnScreen,
  takeScreen,
  type Gpu,
  type Screen
} from '@salpland/gpu'
import { type Changes, FRAME, type Graph, NONE } from '../graph'
import { nodesIn } from '../geometry'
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
  readonly module: GPUShaderModule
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
    create('wire', 'wire', 'ignore', { format: 'sint32x2', stride: 8 }),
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
    module,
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
  private size: number

  constructor(
    private readonly device: GPUDevice,
    private readonly usage: number,
    size: number
  ) {
    this.size = size
    this.buffer = this.create()
  }

  private create(): GPUBuffer {
    return this.device.createBuffer({
      size: this.size,
      usage: this.usage | GPUBufferUsage.COPY_DST
    })
  }

  /** Makes room for an array. Returns whether everything has to be uploaded again. */
  fit(data: Float32Array | Int32Array): boolean {
    if (data.byteLength <= this.size) return false
    this.size = data.byteLength
    this.buffer.destroy()
    this.buffer = this.create()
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

  private readonly device: GPUDevice
  private readonly changes: Changes
  private screen: Screen | undefined
  /** Stays below the new one until that has something to show. */
  private lastScreen: Screen | undefined
  private depth: GPUTexture | undefined
  private depthView: GPUTextureView | undefined
  private width = 0
  private height = 0
  private density = 1

  private readonly settings = new ArrayBuffer(SCENE_SIZE)
  private readonly floats = new Float32Array(this.settings)
  private readonly ints = new Int32Array(this.settings)
  private readonly uniform: GPUBuffer
  private readonly boxes: Mirror
  private readonly looks: Mirror
  private readonly parents: Mirror
  private readonly rows: Mirror
  private readonly wires: Mirror
  private readonly visible: Mirror
  private readonly letters: Mirror
  private sceneGroup: GPUBindGroup | undefined

  private shown = new Int32Array(64)
  private glyphs: Glyphs | undefined
  private atlases: Atlas[] = []
  private atlas: Atlas | undefined
  private glyphGroup: GPUBindGroup | undefined
  private glyphRevision = -1

  private readonly texts: Letters

  private readonly attachment: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: [0, 0, 0, 0]
  }
  private readonly depthAttachment: GPURenderPassDepthStencilAttachment = {
    view: undefined as unknown as GPUTextureView,
    depthLoadOp: 'clear',
    depthClearValue: 0,
    depthStoreOp: 'discard'
  }
  private readonly pass: GPURenderPassDescriptor = {
    colorAttachments: [this.attachment],
    depthStencilAttachment: this.depthAttachment
  }
  private readonly commands: GPUCommandBuffer[] = []

  constructor(
    private readonly gpu: Gpu,
    private readonly programs: Programs,
    private readonly graph: Graph
  ) {
    const { device } = gpu
    this.device = device
    programs.surfaces.add(this)
    this.changes = graph.watch()
    this.element.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none'
    const { STORAGE, VERTEX, UNIFORM } = GPUBufferUsage
    this.uniform = device.createBuffer({
      size: SCENE_SIZE,
      usage: UNIFORM | GPUBufferUsage.COPY_DST
    })
    this.boxes = new Mirror(device, STORAGE, 4096)
    this.looks = new Mirror(device, STORAGE, 4096)
    this.parents = new Mirror(device, STORAGE, 4096)
    this.rows = new Mirror(device, STORAGE, 4096)
    this.wires = new Mirror(device, VERTEX, 4096)
    this.visible = new Mirror(device, VERTEX, 4096)
    this.texts = new Letters(graph)
    this.letters = new Mirror(device, VERTEX, this.texts.data.byteLength)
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
    this.floats.set(readColors(colors), SETTINGS)
    this.ints[7] = theme.dashed.reduce(
      (bits, isDashed, style) => bits | (Number(isDashed) << style),
      0
    )
    if (this.glyphs?.family === theme.font) return
    this.readFont(theme.font)
  }

  /** Lays out all texts again, because the font changed. */
  readFont(family = this.glyphs?.family): void {
    if (!family) return
    this.glyphs = new Glyphs(family)
    for (const atlas of this.atlases) atlas.dispose()
    this.atlases = []
    this.atlas = undefined
    const { order, nodeCount } = this.graph
    for (let at = 0; at < nodeCount; at++) this.changes.contents.add(order[at]!)
  }

  resize(width: number, height: number, density: number): void {
    this.density = density
    this.width = Math.max(1, Math.round(width * density))
    this.height = Math.max(1, Math.round(height * density))
    if (this.screen?.fits(this.width, this.height)) {
      this.sizeCanvas()
      return
    }
    if (this.lastScreen) this.screen?.dispose()
    else this.lastScreen = this.screen
    const screen = (this.screen = takeScreen(this.gpu, this.width, this.height))
    const { canvas } = screen
    this.sizeCanvas()
    this.element.append(canvas)
    this.depth?.destroy()
    this.depth = this.device.createTexture({
      size: [canvas.width, canvas.height],
      format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    })
    this.depthView = this.depth.createView()
  }

  private sizeCanvas(): void {
    const { canvas } = this.screen!
    canvas.style.width = `${canvas.width / this.density}px`
    canvas.style.height = `${canvas.height / this.density}px`
  }

  draw(scene: Scene): boolean {
    const { screen, glyphs, device, programs, graph } = this
    if (!screen || !glyphs) return false
    const count = this.cull(scene)
    this.texts.change(this.changes.contents)
    this.texts.layout(this.shown, this.lettersEnd(count, scene.scale), glyphs)
    this.upload()
    const isSharp = this.pickAtlas(scene, glyphs)
    this.writeSettings(scene, isSharp)

    const encoder = device.createCommandEncoder()
    const texture = screen.nextTexture()
    this.attachment.view = texture.createView()
    this.depthAttachment.view = this.depthView!
    const pass = encoder.beginRenderPass(this.pass)
    pass.setViewport(0, 0, this.width, this.height, 0, 1)
    pass.setBindGroup(0, this.sceneGroup!)
    pass.setPipeline(programs.grid)
    pass.draw(4)
    pass.setPipeline(programs.cards)
    pass.setVertexBuffer(0, this.visible.buffer)
    const frames = this.shownFrames
    if (frames) pass.draw(4, frames)
    if (graph.wireEnd) {
      pass.setPipeline(programs.wires)
      pass.setVertexBuffer(0, this.wires.buffer)
      pass.draw((WIRE_STEPS + 1) * 2, graph.wireEnd)
    }
    if (count > frames) {
      pass.setPipeline(programs.cards)
      pass.setVertexBuffer(0, this.visible.buffer)
      pass.draw(4, count - frames, 0, frames)
    }
    pass.setPipeline(programs.pins)
    if (scene.scale > 0.2) pass.draw(4, graph.rowEnd * 2)
    pass.setPipeline(programs.letters)
    pass.setBindGroup(1, this.glyphGroup!)
    pass.setVertexBuffer(0, this.letters.buffer)
    this.drawLetters(pass, count, scene.scale)
    if (scene.wirePin !== NONE) {
      pass.setPipeline(programs.loose)
      pass.draw((WIRE_STEPS + 1) * 2)
    }
    if (scene.right > scene.left) {
      pass.setPipeline(programs.marquee)
      pass.draw(4)
    }
    pass.end()
    this.commands[0] = encoder.finish()
    device.queue.submit(this.commands)
    this.changes.clear()
    if (screen.isFilled && this.lastScreen) {
      this.lastScreen.dispose()
      this.lastScreen = undefined
      screen.show()
    } else if (screen.isFilled) screen.show()
    return !screen.isFilled || !this.atlas!.isComplete || !(isSharp || scene.isMoving)
  }

  dispose(): void {
    this.programs.surfaces.delete(this)
    this.graph.unwatch(this.changes)
    if (this.screen) returnScreen(this.gpu, this.screen)
    this.lastScreen?.dispose()
    this.depth?.destroy()
    this.uniform.destroy()
    for (const mirror of [
      this.boxes,
      this.looks,
      this.parents,
      this.rows,
      this.wires,
      this.visible,
      this.letters
    ])
      mirror.buffer.destroy()
    for (const atlas of this.atlases) atlas.dispose()
    this.element.remove()
  }

  private shownFrames = 0

  /** Uploads which nodes are visible, lowest first. */
  private cull(scene: Scene): number {
    const { graph } = this
    if (this.shown.length < graph.nodeCount) this.shown = new Int32Array(graph.order.length)
    this.visible.fit(this.shown)
    const margin = 8 / scene.scale
    const count = nodesIn(
      graph,
      scene.x - margin,
      scene.y - margin,
      scene.x + scene.width / scene.scale + margin,
      scene.y + scene.height / scene.scale + margin,
      this.shown
    )
    let frames = 0
    while (frames < count && graph.look[this.shown[frames]! * 2]! & FRAME) frames++
    this.shownFrames = frames
    if (count) this.device.queue.writeBuffer(this.visible.buffer, 0, this.shown, 0, count)
    return count
  }

  private upload(): void {
    const { graph, changes } = this
    const { nodes, contents, wires } = changes
    const isNew =
      [
        this.boxes.fit(graph.box),
        this.looks.fit(graph.look),
        this.parents.fit(graph.parent),
        this.rows.fit(graph.row)
      ].includes(true) || !this.sceneGroup
    const { queue } = this.device
    if (isNew) {
      queue.writeBuffer(this.boxes.buffer, 0, graph.box)
      queue.writeBuffer(this.looks.buffer, 0, graph.look)
      queue.writeBuffer(this.parents.buffer, 0, graph.parent)
      queue.writeBuffer(this.rows.buffer, 0, graph.row)
      this.sceneGroup = this.device.createBindGroup({
        layout: this.programs.sceneLayout,
        entries: [
          { binding: 0, resource: { buffer: this.uniform } },
          { binding: 1, resource: { buffer: this.boxes.buffer } },
          { binding: 2, resource: { buffer: this.looks.buffer } },
          { binding: 3, resource: { buffer: this.parents.buffer } },
          { binding: 4, resource: { buffer: this.rows.buffer } }
        ]
      })
    } else {
      this.boxes.send(graph.box, nodes, 4)
      this.looks.send(graph.look, nodes, 2)
      if (changes.order) this.parents.send(graph.parent, nodes, 1)
      if (contents.count) queue.writeBuffer(this.rows.buffer, 0, graph.row, 0, graph.rowEnd * 2)
    }
    if (this.wires.fit(graph.wire)) queue.writeBuffer(this.wires.buffer, 0, graph.wire)
    else this.wires.send(graph.wire, wires, 2)
    const { data, changed } = this.texts
    if (this.letters.fit(data)) queue.writeBuffer(this.letters.buffer, 0, data)
    else
      for (let at = 0; at < changed.length; at += 2) {
        const first = changed[at]! * GLYPH
        const size = changed[at + 1]! * GLYPH - first
        queue.writeBuffer(this.letters.buffer, first * 4, data, first, size)
      }
    changed.length = 0
  }

  /** Returns whether the glyphs are in the size that they are shown in. */
  private pickAtlas(scene: Scene, glyphs: Glyphs): boolean {
    const wanted = Math.round(Math.max(scene.scale, 0.5) * this.density * FONT_SIZE * 2) / 2
    const size = Math.min(wanted, 128)
    let next = this.atlases.find(atlas => atlas.size === size)
    const current = this.atlas
    // While the camera moves, glyphs in a similar size are good enough.
    const isUsable = current && size < current.size * 1.6 && size > current.size * 0.45
    if (!next && !(scene.isMoving && isUsable)) {
      next = new Atlas(this.device, glyphs, size)
      this.atlases.push(next)
    }
    next?.fill(!current)
    if (current && current !== next && !current.isComplete) current.fill(true)
    if (next?.isComplete) this.atlas = next
    this.atlas ??= next!
    const atlas = this.atlas
    if (this.atlases.length > MOST_ATLASES) {
      const old = this.atlases.findIndex(other => other !== atlas && other !== next)
      this.atlases.splice(old, 1)[0]!.dispose()
    }
    if (atlas !== current || atlas.revision !== this.glyphRevision) {
      this.glyphRevision = atlas.revision
      this.glyphGroup = this.device.createBindGroup({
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

  private writeSettings(scene: Scene, isSharp: boolean): void {
    const { floats, ints, density, atlas, graph } = this
    const scale = scene.scale * density
    floats[0] = this.width
    floats[1] = this.height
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
    this.device.queue.writeBuffer(this.uniform, 0, this.settings)
  }

  /** From far away, only the names of frames are shown, and frames come first. */
  private lettersEnd(count: number, scale: number): number {
    return scale < HEADERS_SCALE ? this.shownFrames : count
  }

  /** One call to draw for all visible nodes whose glyphs are close to each other in memory. */
  private drawLetters(pass: GPURenderPassEncoder, count: number, scale: number): void {
    const { shown } = this
    const { first: firstLetter, count: letterCount } = this.texts
    const end = this.lettersEnd(count, scale)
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
