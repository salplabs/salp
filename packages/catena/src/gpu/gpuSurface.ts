import {
  connected,
  connectGpu,
  returnScreen,
  takeScreen,
  type Gpu,
  type Screen
} from '@salpland/gpu'
import { type Changes, FRAME, type Graph, NONE, PIN_MASK, type Texts } from '../graph'
import { FONT_SIZE, gridStep, HEADERS_SCALE, type Scene, type Surface, type Theme } from '../scene'
import type { SlotSet } from '../slots'
import { BOLD, type Glyphs, glyphsOf } from '../text'
import { type Atlas, Font, readback, sizeAt } from './atlas'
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
/** Glyphs that are out of sight cost the GPU less than another call to draw. */
const LARGEST_GAP = 3000
/** The same for pins, which are worth less: a card far from all others must not cost much. */
const LARGEST_PIN_GAP = 256
/** With more changed places than this, one large upload is cheaper than many small ones. */
const MOST_UPLOADS = 64

/** In the same order as the parallel compilation below. */
const enum Pipeline {
  Grid,
  Cards,
  Pins,
  Wires,
  Loose,
  Letters,
  Marquee
}
type Programs = Awaited<ReturnType<typeof compile>>

const compiling = new WeakMap<Gpu, Promise<Programs>>()
let ready: Programs | undefined

async function load(): Promise<Programs | null> {
  const gpu = await connectGpu()
  if (!gpu) return null
  let programs = compiling.get(gpu)
  if (!programs) compiling.set(gpu, (programs = compile(gpu)))
  const compiled = await programs
  return connected === gpu ? (ready = compiled) : null
}

/**
 * A surface that the GPU draws, or null where that is not possible. At once if the GPU is ready, so
 * that the DOM has nothing to do.
 */
export function createGpuSurface(
  graph: Graph,
  texts: Texts
): GpuSurface | Promise<GpuSurface | null> {
  if (ready && ready.gpu === connected) return new GpuSurface(ready, graph, texts)
  return load().then(programs => programs && new GpuSurface(programs, graph, texts))
}

/** Compiles the programs, and measures and draws the letters of English, a few per frame. */
export async function prepareGpu(family: string): Promise<void> {
  const programs = await load()
  if (!programs) return
  const font = fontOf(programs, glyphsOf(family))
  const size = sizeAt(1, devicePixelRatio)
  const atlas = font.find(size) ?? font.add(size)
  for (let code = 32; code < 127; code++) {
    const letter = String.fromCharCode(code)
    font.glyphs.glyph(letter, 0)
    font.glyphs.glyph(letter, BOLD)
    if (code % 16) continue
    await new Promise(requestAnimationFrame)
    atlas.fill(false)
  }
  atlas.fill(false)
}

function fontOf(programs: Programs, glyphs: Glyphs): Font {
  if (programs.font?.glyphs !== glyphs) {
    programs.font?.clear()
    programs.font = new Font(programs.gpu.device, glyphs)
  }
  return programs.font
}

async function compile(gpu: Gpu) {
  const { device, format } = gpu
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
  const create = (name: string, attribute?: GPUVertexFormat) =>
    device.createRenderPipelineAsync({
      layout: name === 'letter' ? letterLayout : layout,
      vertex: {
        module,
        entryPoint: `${name}Vertex`,
        buffers: attribute
          ? [
              {
                arrayStride: attribute === 'uint32' ? 4 : 12,
                stepMode: 'instance',
                attributes: [{ shaderLocation: 0, offset: 0, format: attribute }]
              }
            ]
          : []
      },
      fragment: {
        module,
        entryPoint: `${name === 'loose' ? 'wire' : name}Color`,
        targets: [{ format, blend: { color: blend, alpha: blend } }]
      },
      primitive: { topology: 'triangle-strip' },
      depthStencil: {
        format: DEPTH_FORMAT,
        depthWriteEnabled: name === 'card',
        depthCompare:
          name === 'pin' || name === 'letter' || name === 'card' ? 'greater-equal' : 'always'
      }
    })
  const pipelines = await Promise.all([
    create('grid'),
    create('card', 'uint32'),
    create('pin'),
    create('wire', 'sint32x3'),
    create('loose'),
    create('letter', 'uint32x3'),
    create('marquee')
  ])
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  const surfaces = new Set<GpuSurface>()
  // Only once, because the connection would hold on to every graph that listens to it by itself.
  void device.lost.then(() => {
    for (const surface of surfaces) surface.onLost?.()
  })
  return {
    gpu,
    font: undefined as Font | undefined,
    sceneLayout,
    glyphLayout,
    pipelines,
    sampler,
    surfaces
  }
}

/** A buffer of the GPU that follows an array of the graph. */
class Mirror {
  buffer!: GPUBuffer

  constructor(
    private readonly device: GPUDevice,
    private readonly usage: number
  ) {}

  /** Create at first use, when the actual column size is known. */
  fit(data: Float32Array | Int32Array): boolean {
    if (this.buffer && data.byteLength <= this.buffer.size) return false
    this.buffer?.destroy()
    this.buffer = this.device.createBuffer({
      size: data.byteLength,
      usage: this.usage | GPUBufferUsage.COPY_DST
    })
    return true
  }

  /** Uploads `fields` numbers per slot, for the slots that changed. */
  send(
    data: Float32Array<ArrayBuffer> | Int32Array<ArrayBuffer>,
    slots: SlotSet,
    fields: number
  ): boolean {
    const { queue } = this.device
    const { list, count } = slots
    if (this.fit(data)) {
      queue.writeBuffer(this.buffer, 0, data)
      return true
    }
    if (!count) return false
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
    } else
      for (let at = 0; at < count; at++)
        queue.writeBuffer(this.buffer, list[at]! * fields * 4, data, list[at]! * fields, fields)
    return false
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

  #font: Font | undefined
  #atlas: Atlas | undefined
  #glyphGroup: GPUBindGroup | undefined
  #glyphRevision = -1

  readonly #texts: Letters

  readonly #attachment: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    loadOp: 'clear',
    storeOp: 'store'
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
    private readonly programs: Programs,
    private readonly graph: Graph,
    texts: Texts
  ) {
    const { device } = programs.gpu
    this.#device = device
    programs.surfaces.add(this)
    this.#changes = graph.watch()
    this.element.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none'
    const { STORAGE, VERTEX, UNIFORM } = GPUBufferUsage
    this.#uniform = device.createBuffer({
      size: SCENE_SIZE,
      usage: UNIFORM | GPUBufferUsage.COPY_DST
    })
    this.#tables = [0, 1, 2, 3].map(() => new Mirror(device, STORAGE))
    this.#visible = new Mirror(device, VERTEX)
    this.#texts = new Letters(graph, texts)
    this.#letters = new Mirror(device, VERTEX)
  }

  setTheme(theme: Theme): void {
    const colors = new Array<string>(COLORS).fill('#0000')
    const put = (first: number, some: readonly string[]) =>
      some.forEach((color, index) => (colors[first + index] = color))
    // In the order of the shader, from CARD to GRID.
    put(CARD, [
      theme.card,
      theme.header,
      theme.border,
      theme.text,
      theme.muted,
      theme.accent,
      theme.warning,
      theme.grid
    ])
    put(KINDS, theme.kinds)
    put(PINS, theme.pins)
    put(WIRES, theme.wires)
    this.#floats.set(readColors(colors), SETTINGS)
    this.#ints[7] = theme.dashed.reduce(
      (bits, isDashed, style) => bits | (Number(isDashed) << style),
      0
    )
    this.#device.queue.writeBuffer(this.#uniform, SETTINGS * 4, this.#floats, SETTINGS)
    if (this.#font?.glyphs.family !== theme.font) this.#useFont(glyphsOf(theme.font))
  }

  readFont(): void {
    const old = this.#font?.glyphs
    if (old) this.#useFont(glyphsOf(old.family, old))
  }

  /** Lays out all texts again, because the font changed. */
  #useFont(glyphs: Glyphs): void {
    const isFirst = !this.#font
    this.#leaveFont()
    this.#font = fontOf(this.programs, glyphs)
    if (isFirst) return
    const { order, nodeCount } = this.graph
    for (let at = 0; at < nodeCount; at++) this.#changes.contents.add(order[at]!)
  }

  #leaveFont(): void {
    if (this.#atlas) this.#atlas.users--
    this.#atlas = undefined
    // The next graph starts with the letters of this one, unless the font is another one by now.
    if (this.#font !== this.programs.font) this.#font?.clear()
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
    const screen = (this.#screen = takeScreen(this.programs.gpu, this.#width, this.#height))
    const { canvas } = screen
    this.#sizeCanvas()
    this.element.append(canvas)
    this.#depth?.destroy()
    this.#depth = this.#device.createTexture({
      size: [canvas.width, canvas.height],
      format: DEPTH_FORMAT,
      // The pass clears and discards depth. Tile GPUs may keep it entirely on chip.
      usage: GPUTextureUsage.RENDER_ATTACHMENT | (GPUTextureUsage.TRANSIENT_ATTACHMENT ?? 0)
    })
    this.#depthView = this.#depth.createView()
  }

  #sizeCanvas(): void {
    const { canvas } = this.#screen!
    canvas.style.width = `${canvas.width / this.#density}px`
    canvas.style.height = `${canvas.height / this.#density}px`
  }

  draw(scene: Scene, isRepeat: boolean): boolean {
    const { pipelines } = this.programs
    const screen = this.#screen
    const font = this.#font
    const device = this.#device
    if (!screen || !font) return false
    const list = scene.visible
    const count = this.#cull(scene)
    const labels = scene.scale < HEADERS_SCALE ? this.#shownFrames : count
    this.#texts.change(this.#changes.contents)
    this.#texts.layout(list.data, labels, font.glyphs)
    if (!this.#sceneGroup || !this.#changes.isEmpty || this.#texts.changed.length) this.#upload()
    const isSharp = this.#pickAtlas(scene, font)
    this.#writeSettings(scene, isSharp)

    const encoder = device.createCommandEncoder()
    if (!isRepeat) screen.outdate()
    const texture = screen.nextTexture()
    this.#attachment.view = texture.createView()
    this.#depthAttachment.view = this.#depthView!
    const pass = encoder.beginRenderPass(this.#pass)
    pass.setViewport(0, 0, this.#width, this.#height, 0, 1)
    pass.setBindGroup(0, this.#sceneGroup!)
    pass.setPipeline(pipelines[Pipeline.Grid])
    pass.draw(4)
    pass.setPipeline(pipelines[Pipeline.Cards])
    pass.setVertexBuffer(0, this.#visible.buffer)
    const frames = this.#shownFrames
    if (frames) pass.draw(4, frames)
    if (list.end > count) {
      pass.setPipeline(pipelines[Pipeline.Wires])
      pass.setVertexBuffer(0, this.#visible.buffer, count * 4)
      pass.draw((WIRE_STEPS + 1) * 2, (list.end - count) / 3)
    }
    if (count > frames) {
      pass.setPipeline(pipelines[Pipeline.Cards])
      pass.setVertexBuffer(0, this.#visible.buffer)
      pass.draw(4, count - frames, 0, frames)
    }
    pass.setPipeline(pipelines[Pipeline.Pins])
    if (scene.scale > 0.2) this.#drawPins(pass, list.data, count)
    pass.setPipeline(pipelines[Pipeline.Letters])
    pass.setBindGroup(1, this.#glyphGroup!)
    pass.setVertexBuffer(0, this.#letters.buffer)
    this.#drawLetters(pass, list.data, labels)
    if (scene.wirePin !== NONE) {
      pass.setPipeline(pipelines[Pipeline.Loose])
      pass.draw((WIRE_STEPS + 1) * 2)
    }
    if (scene.right > scene.left) {
      pass.setPipeline(pipelines[Pipeline.Marquee])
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
    if (this.#atlas!.isComplete && (isSharp || scene.isMoving)) return !screen.isCurrent
    screen.outdate()
    return true
  }

  dispose(): void {
    this.programs.surfaces.delete(this)
    this.graph.unwatch(this.#changes)
    if (this.#screen) returnScreen(this.programs.gpu, this.#screen)
    this.#lastScreen?.dispose()
    this.#depth?.destroy()
    this.#uniform.destroy()
    for (const mirror of [...this.#tables, this.#visible, this.#letters]) mirror.buffer?.destroy()
    this.#leaveFont()
    this.element.remove()
  }

  #shownFrames = 0
  /** Enough for every row that a pin can belong to. */
  readonly #bands = new Int32Array((PIN_MASK + 1) >> 11)

  #cull(scene: Scene): number {
    const { graph } = this
    const list = scene.visible
    if (list.update(scene, this.#changes)) {
      let frames = 0
      while (frames < list.count && graph.look[list.data[frames]! * 2]! & FRAME) frames++
      this.#shownFrames = frames
      this.#visible.fit(list.data)
      if (list.end) this.#device.queue.writeBuffer(this.#visible.buffer, 0, list.data, 0, list.end)
    }
    return list.count
  }

  /** One bit per 32 row slots. Emit disjoint runs in pin order, even after raises. */
  #drawPins(pass: GPURenderPassEncoder, shown: Int32Array, count: number): void {
    const { graph } = this
    const { firstRow, rowCount, rowEnd } = graph
    const bands = this.#bands
    for (let at = 0; at < count; at++) {
      const node = shown[at]!
      const first = firstRow[node]!
      const end = first + rowCount[node]!
      for (let band = first >> 5; band << 5 < end; band++) bands[band >> 5]! |= 1 << band
    }
    for (let word = 0; word << 10 < rowEnd; word++) {
      for (let bits = bands[word]!; bits; bits &= bits - 1) {
        const first = (word * 32 + 31 - Math.clz32(bits & -bits)) << 6
        this.#extend(pass, first, Math.min(first + 64, rowEnd * 2), LARGEST_PIN_GAP)
      }
      bands[word] = 0
    }
    this.#extend(pass)
  }

  #start = 0
  #stop = 0

  /** Draws everything up to a range that is far away, which the next call goes on from. */
  #extend(pass: GPURenderPassEncoder, first = NONE, stop = 0, gap = 0): void {
    if (this.#stop && first >= this.#start && first - this.#stop < gap) {
      this.#stop = Math.max(this.#stop, stop)
      return
    }
    if (this.#stop) pass.draw(4, this.#stop - this.#start, 0, this.#start)
    this.#start = first
    this.#stop = stop
  }

  #upload(): void {
    const { graph } = this
    const changes = this.#changes
    const tables = this.#tables
    const { nodes } = changes
    const { queue } = this.#device
    const [boxes, looks, parents, rows] = tables as [Mirror, Mirror, Mirror, Mirror]
    // Grow and initialize only the columns that ran out of room.
    let fresh = boxes.send(graph.box, nodes, 4)
    fresh = looks.send(graph.look, nodes, 2) || fresh
    if (changes.order) fresh = parents.send(graph.parent, nodes, 1) || fresh
    fresh = rows.send(graph.row, changes.rows, 2) || fresh
    if (fresh) {
      this.#sceneGroup = this.#device.createBindGroup({
        layout: this.programs.sceneLayout,
        entries: [this.#uniform, ...tables.map(({ buffer }) => buffer)].map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }))
      })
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
  #pickAtlas(scene: Scene, font: Font): boolean {
    const size = sizeAt(scene.scale, this.#density)
    const current = this.#atlas
    let next = current?.size === size ? current : font.find(size)
    // While the camera moves, glyphs in a similar size are good enough.
    const isUsable = current && size < current.size * 1.6 && size > current.size * 0.45
    if (!next && !(scene.isMoving && isUsable)) next = font.add(size)
    next?.fill(!current)
    if (current && current !== next && !current.isComplete) current.fill(true)
    if (next?.isComplete) this.#atlas = next
    this.#atlas ??= next!
    const atlas = this.#atlas
    if (atlas !== current) {
      atlas.users++
      if (current) current.users--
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
    floats[18] = atlas!.baseline
    ints[19] = PINS + (scene.wirePin === NONE ? 0 : graph.pinType(scene.wirePin))
    floats[20] = scene.left
    floats[21] = scene.top
    floats[22] = scene.right
    floats[23] = scene.bottom
    const { selectedRow } = scene
    ints[24] = selectedRow === NONE ? NONE : graph.nodeOfRow(selectedRow)
    ints[25] = selectedRow === NONE ? NONE : graph.indexOfRow(selectedRow)
    ints[26] = scene.movedWire
    floats[27] = gridStep(scene.scale) * density
    this.#device.queue.writeBuffer(this.#uniform, 0, this.#settings, 0, SETTINGS * 4)
  }

  /** One call to draw for all visible nodes whose glyphs are close to each other in memory. */
  #drawLetters(pass: GPURenderPassEncoder, shown: Int32Array, end: number): void {
    const { first: firstLetter, count: letterCount } = this.#texts
    // Nodes that were added together are next to each other, so sorting is not worth it.
    for (let at = 0; at < end; at++) {
      const node = shown[at]!
      const size = letterCount[node]!
      const first = firstLetter[node]!
      if (size) this.#extend(pass, first, first + size, LARGEST_GAP)
    }
    this.#extend(pass)
  }
}

/** Any CSS colors, multiplied with their opacity as the GPU blends them. */
function readColors(colors: readonly string[]): Float32Array {
  // One pixel each, because reading them back takes longer than drawing them.
  const context = readback(colors.length, 1)
  colors.forEach((color, index) => {
    context.fillStyle = color
    context.fillRect(index, 0, 1, 1)
  })
  const { data } = context.getImageData(0, 0, colors.length, 1)
  return Float32Array.from(data, (value, at) =>
    at % 4 === 3 ? value / 255 : (value * data[at | 3]!) / 65025
  )
}
