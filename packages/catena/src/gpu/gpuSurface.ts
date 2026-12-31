import {
  connected,
  connectGpu,
  returnScreen,
  takeScreen,
  type Gpu,
  type Screen
} from '@salplabs/gpu'
import { type Changes, FRAME, type Graph, NONE, PIN_MASK, type Texts } from '../graph'
import {
  colorsOf,
  FONT_SIZE,
  gridStep,
  HEADERS_SCALE,
  type Scene,
  type Surface,
  type Theme
} from '../scene'
import { BOLD, type Glyphs, glyphsOf } from '../text'
import { type Atlas, atlasOf, readback, sizeAt } from './atlas'
import { Letters } from './letters'
import { Mirror } from './mirror'
import { GLYPH, SCENE_SIZE, SETTINGS, SHADER, WIRE_STEPS } from './shader'

const DEPTH_FORMAT = 'depth32float'
/** Glyphs that are out of sight cost the GPU less than another call to draw. */
const LARGEST_GAP = 3000
/** The same for pins, which are worth less: a card far from all others must not cost much. */
const LARGEST_PIN_GAP = 256

/** In the same order as the parallel compilation below. */
const enum Pipeline {
  Grid,
  Cards,
  Pins,
  Wires,
  Letters
}
type Programs = Awaited<ReturnType<typeof compile>>

const compiling = new WeakMap<Gpu, Promise<Programs>>()

async function load(): Promise<Programs | null> {
  const gpu = await connectGpu()
  if (!gpu) return null
  let programs = compiling.get(gpu)
  if (!programs) compiling.set(gpu, (programs = compile(gpu)))
  const compiled = await programs
  return connected === gpu ? compiled : null
}

/**
 * A surface that the GPU draws, or null where that is not possible. If the GPU is ready, that is
 * before the next frame, so the DOM has nothing to do.
 */
export async function createGpuSurface(graph: Graph, texts: Texts): Promise<GpuSurface | null> {
  const programs = await load()
  return programs && new GpuSurface(programs, graph, texts)
}

/**
 * Does what the first graph would have to wait for otherwise, for the font of its theme. To be called
 * when the code of an editor has loaded. A graph that opens before this is done works all the same.
 */
export async function prepareGraph(font: string, usesGpu: boolean): Promise<void> {
  const glyphs = glyphsOf(font)
  // The first letter has the browser find and read the font.
  glyphs.glyph('a', 0)
  const programs = usesGpu && (await load())
  if (!programs) return
  // The letters of English at their own size, and at the smallest one, which an overview has.
  const atlases = [1, 0].map(scale => atlasOf(programs, glyphs, sizeAt(scale, devicePixelRatio))!)
  for (let code = 32; code < 127; code++) {
    const letter = String.fromCharCode(code)
    glyphs.glyph(letter, 0)
    glyphs.glyph(letter, BOLD)
    // A few per frame.
    if (code % 16 !== 14) continue
    for (const atlas of atlases) {
      await new Promise(requestAnimationFrame)
      atlas.fill(false)
    }
  }
}

async function compile(gpu: Gpu) {
  const { device, format } = gpu
  const module = device.createShaderModule({ code: SHADER })
  const { VERTEX, FRAGMENT } = GPUShaderStage
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: VERTEX | FRAGMENT, buffer: {} },
      ...[1, 2, 3, 4, 5].map((binding): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: VERTEX,
        buffer: { type: 'read-only-storage' }
      })),
      { binding: 6, visibility: FRAGMENT, texture: {} },
      { binding: 7, visibility: FRAGMENT, sampler: {} }
    ]
  })
  const blend = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } as const
  const create = (name: string, attribute?: GPUVertexFormat) =>
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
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
        entryPoint: `${name}Color`,
        targets: [{ format, blend: { color: blend, alpha: blend } }]
      },
      primitive: { topology: 'triangle-strip' },
      depthStencil: {
        format: DEPTH_FORMAT,
        depthWriteEnabled: name === 'card',
        depthCompare: 'greater-equal'
      }
    })
  const pipelines = await Promise.all([
    create('grid'),
    create('card', 'uint32'),
    create('pin'),
    create('wire', 'sint32x3'),
    create('letter', 'uint32x3')
  ])
  const surfaces = new Set<GpuSurface>()
  // Only once, because the connection would hold on to every graph that listens to it by itself.
  void device.lost.then(() => {
    for (const surface of surfaces) surface.onLost?.()
  })
  return {
    gpu,
    atlases: [] as Atlas[],
    layout,
    pipelines,
    surfaces
  }
}

export class GpuSurface implements Surface {
  readonly element = document.createElement('div')
  /** Called once the GPU is no longer there. */
  onLost: (() => void) | undefined

  readonly #programs: Programs
  readonly #device: GPUDevice
  readonly #changes: Changes
  #screen: Screen | undefined
  /** Stays below the new one until that has something to show. */
  #lastScreen: Screen | undefined
  #depth: GPUTexture | undefined
  #width = 0
  #height = 0
  #density = 1

  readonly #settings = new ArrayBuffer(SCENE_SIZE)
  readonly #floats = new Float32Array(this.#settings)
  readonly #ints = new Int32Array(this.#settings)
  readonly #uniform: Mirror
  /** Boxes, looks, parents and rows, in the order of the shader. */
  readonly #tables: readonly Mirror[]
  readonly #visible: Mirror
  readonly #letters: Mirror
  /** What the shader reads. */
  #group: GPUBindGroup | undefined
  #revision = 0

  #glyphs: Glyphs | undefined
  #atlas: Atlas | undefined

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
    programs: Programs,
    private readonly graph: Graph,
    texts: Texts
  ) {
    const { device } = programs.gpu
    this.#programs = programs
    this.#device = device
    programs.surfaces.add(this)
    this.#changes = graph.watch()
    this.element.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none'
    this.#uniform = new Mirror(device)
    this.#visible = new Mirror(device)
    this.#letters = new Mirror(device)
    this.#tables = [0, 1, 2, 3].map(() => new Mirror(device, () => (this.#group = undefined)))
    this.#uniform.fit(this.#floats)
    this.#texts = new Letters(graph, texts)
  }

  setTheme(theme: Theme): void {
    this.#floats.set(readColors(colorsOf(theme)), SETTINGS)
    this.#ints[7] = theme.dashed.reduce((bits, isDashed, style) => bits | (+isDashed << style), 0)
    this.#device.queue.writeBuffer(this.#uniform.buffer, SETTINGS * 4, this.#floats, SETTINGS)
    if (this.#glyphs?.family !== theme.font) this.#useFont(glyphsOf(theme.font))
  }

  /** Starts again with new glyphs, or with those of another graph that has done so already. */
  readFont(): void {
    const old = this.#glyphs
    if (old) this.#useFont(glyphsOf(old.family, old))
  }

  /** Lays out all texts again, because their glyphs have other numbers now. */
  #useFont(glyphs: Glyphs): void {
    this.#useAtlas()
    this.#glyphs = glyphs
    for (let node = 0; node < this.graph.nodeEnd; node++) this.#changes.contents.add(node)
  }

  /** The next graph starts with the letters of this one, so they stay for a while. */
  #useAtlas(atlas?: Atlas): void {
    if (atlas) atlas.users++
    if (this.#atlas) this.#atlas.users--
    this.#atlas = atlas
    this.#group = undefined
  }

  resize(width: number, height: number, density: number): void {
    this.#density = density
    this.#width = Math.max(1, Math.round(width * density))
    this.#height = Math.max(1, Math.round(height * density))
    if (!this.#screen?.fits(this.#width, this.#height)) {
      if (this.#lastScreen) this.#screen?.dispose()
      else this.#lastScreen = this.#screen
      const { canvas } = (this.#screen = takeScreen(this.#programs.gpu, this.#width, this.#height))
      this.element.append(canvas)
      this.#depth?.destroy()
      this.#depth = this.#device.createTexture({
        size: [canvas.width, canvas.height],
        format: DEPTH_FORMAT,
        // The pass clears and discards depth. Tile GPUs may keep it entirely on chip.
        usage: GPUTextureUsage.RENDER_ATTACHMENT | (GPUTextureUsage.TRANSIENT_ATTACHMENT ?? 0)
      })
      this.#depthAttachment.view = this.#depth.createView()
    }
    const { canvas } = this.#screen!
    canvas.style.width = `${canvas.width / density}px`
    canvas.style.height = `${canvas.height / density}px`
  }

  draw(scene: Scene, isRepeat: boolean): boolean {
    const screen = this.#screen
    const device = this.#device
    if (!screen || !this.#glyphs) return false
    const list = scene.visible
    const count = this.#cull(scene)
    const labels = scene.scale < HEADERS_SCALE ? this.#shownFrames : count
    // Most glyphs in a full atlas are of texts that nobody sees any more, so another one starts with
    // those that show.
    if (!this.#prepareTexts(scene, labels)) {
      this.readFont()
      this.#prepareTexts(scene, labels)
    }
    const isSharp = this.#atlas!.size === sizeAt(scene.scale, this.#density)
    this.#writeSettings(scene, isSharp)

    const encoder = device.createCommandEncoder()
    if (!isRepeat) screen.outdate()
    this.#attachment.view = screen.nextTexture().createView()
    const pass = encoder.beginRenderPass(this.#pass)
    pass.setViewport(0, 0, this.#width, this.#height, 0, 1)
    const use = (pipeline: Pipeline, buffer = this.#visible.buffer, offset = 0) => {
      pass.setPipeline(this.#programs.pipelines[pipeline])
      pass.setVertexBuffer(0, buffer, offset)
    }
    pass.setBindGroup(0, this.#group!)
    use(Pipeline.Grid)
    pass.draw(4)
    const frames = this.#shownFrames
    use(Pipeline.Cards)
    if (frames) pass.draw(4, frames)
    use(Pipeline.Wires, undefined, count * 4)
    if (list.end > count) pass.draw((WIRE_STEPS + 1) * 2, (list.end - count) / 3)
    use(Pipeline.Cards)
    if (count > frames) pass.draw(4, count - frames, 0, frames)
    use(Pipeline.Pins)
    if (scene.scale > 0.2) this.#drawPins(pass, list.data, count)
    use(Pipeline.Letters, this.#letters.buffer)
    this.#drawLetters(pass, list.data, labels)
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
    this.#programs.surfaces.delete(this)
    this.graph.unwatch(this.#changes)
    if (this.#screen) returnScreen(this.#programs.gpu, this.#screen)
    this.#lastScreen?.dispose()
    this.#depth?.destroy()
    for (const mirror of [this.#uniform, this.#visible, this.#letters, ...this.#tables])
      mirror.buffer?.destroy()
    this.#useAtlas()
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
    boxes.send(graph.box, nodes, 4)
    looks.send(graph.look, nodes, 2)
    if (changes.order) parents.send(graph.parent, nodes, 1)
    rows.send(graph.row, changes.rows, 2)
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

  /**
   * Lays out the texts of the first `count` visible nodes, and draws glyphs that are missing.
   * Returns whether there was room for them.
   */
  #prepareTexts(scene: Scene, count: number): boolean {
    const glyphs = this.#glyphs!
    const texts = this.#texts
    texts.change(this.#changes.contents)
    texts.layout(scene.visible.data, count, glyphs)
    if (!this.#group || !this.#changes.isEmpty || texts.changed.length) this.#upload()

    const size = sizeAt(scene.scale, this.#density)
    const current = this.#atlas
    // While the camera moves, glyphs in a similar size are good enough.
    const isUsable = current && size < current.size * 1.6 && size > current.size * 0.45
    const next = atlasOf(this.#programs, glyphs, size, !(scene.isMoving && isUsable))
    let fits = !next || next.fill(!current)
    if (current && current !== next) fits = current.fill(true) && fits
    const atlas = next?.isComplete || !current ? next! : current
    if (atlas !== current) this.#useAtlas(atlas)
    if (this.#revision !== atlas.revision) this.#group = undefined
    this.#revision = atlas.revision
    this.#group ??= this.#device.createBindGroup({
      layout: this.#programs.layout,
      entries: [
        ...[this.#uniform, ...this.#tables, atlas.places].map(({ buffer }) => ({ buffer })),
        atlas.texture.createView(),
        this.#device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
      ].map((resource, binding) => ({ binding, resource }))
    })
    return fits
  }

  #writeSettings(scene: Scene, isSharp: boolean): void {
    const { graph } = this
    const floats = this.#floats
    const ints = this.#ints
    const density = this.#density
    const atlas = this.#atlas!
    const scale = scene.scale * density
    floats[0] = this.#width
    floats[1] = this.#height
    floats[2] = scene.x
    floats[3] = scene.y
    floats[4] = scale
    floats[5] = density
    const isStill = isSharp && !scene.isMoving && scene.scale >= 0.5
    floats[6] = +isStill
    ints[8] = scene.hoveredNode
    ints[9] = scene.hoveredPin
    ints[10] = scene.hoveredWire
    ints[11] = scene.selectedWire
    ints[12] = scene.wirePin
    ints[13] = scene.wireTarget
    // Without a selected row, this is the header, which never is.
    ints[14] = graph.nodeOfRow(scene.selectedRow)
    ints[15] = graph.indexOfRow(scene.selectedRow)
    ints[16] = scene.legalTypes
    floats[17] = isStill ? 1 : (scale * FONT_SIZE) / atlas.size
    floats[18] = atlas.baseline
    ints[19] = scene.movedWire
    floats[20] = gridStep(scene.scale) * density
    this.#device.queue.writeBuffer(this.#uniform.buffer, 0, this.#settings, 0, SETTINGS * 4)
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
