import type { Gpu, Screen as GpuScreen } from '@salpland/pegea/gpu'
import { connectGpu, Screen } from '@salpland/pegea/gpu'
import {
  type Changes,
  FRAME,
  type Graph,
  NONE,
  SLOT_BITS,
  FRAME_HEADER,
  HEADER,
  ROW
} from '../graph'
import { nodesIn } from '../geometry'
import {
  FONT_SIZE,
  HEADERS_SCALE,
  type Scene,
  type Surface,
  TEXT_INSET,
  type Theme
} from '../scene'
import { grown, Ranges, type SlotSet } from '../slots'
import { BOLD, Glyphs } from '../text'
import { Atlas } from './atlas'
import {
  ACCENT,
  ALARM,
  BORDER,
  CARD,
  GLYPH,
  GRID,
  HEAD,
  KINDS,
  MUTED,
  PARTS,
  PINS,
  SCENE_SIZE,
  SETTINGS,
  SHADER,
  SMALL,
  TEXT,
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
}

const programs = new WeakMap<GPUDevice, Promise<Programs>>()

/** A surface that the GPU draws, or null where that is not possible. */
export async function createGpuSurface(graph: Graph): Promise<GpuSurface | null> {
  const gpu = await connectGpu()
  if (!gpu) return null
  let ready = programs.get(gpu.device)
  if (!ready) programs.set(gpu.device, (ready = compile(gpu)))
  return new GpuSurface(gpu, await ready, graph)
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
    sampler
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
  /** Resolves once the GPU is no longer there. */
  readonly lost: Promise<unknown>

  private readonly device: GPUDevice
  private readonly changes: Changes
  private screen: GpuScreen | undefined
  /** Stays below the new one until that has something to show. */
  private lastScreen: GpuScreen | undefined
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

  /** The glyphs of all texts. Every node has a range, and those of a header come first. */
  private letter = new Int32Array(GLYPH * 1024)
  private readonly letterRanges = new Ranges()
  private firstLetter = new Int32Array(64)
  private letterCount = new Int32Array(64)
  private letterRoom = new Int32Array(64)
  private readonly changedLetters = { first: Infinity, last: 0 }
  private readonly line = new Int32Array(256)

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
    this.lost = device.lost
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
    this.letters = new Mirror(device, VERTEX, this.letter.byteLength)
  }

  setTheme(theme: Theme): void {
    const put = (index: number, color: string | undefined) => {
      if (color) this.floats.set(readColor(color), SETTINGS + index * 4)
    }
    put(CARD, theme.card)
    put(HEAD, theme.header)
    put(BORDER, theme.border)
    put(TEXT, theme.text)
    put(MUTED, theme.muted)
    put(ACCENT, theme.accent)
    put(ALARM, theme.warning)
    put(GRID, theme.grid)
    theme.kinds.forEach((color, kind) => put(KINDS + kind, color))
    theme.pins.forEach((color, type) => put(PINS + type, color))
    theme.wires.forEach((color, style) => put(WIRES + style, color))
    this.ints[7] = theme.dashed.reduce(
      (bits, isDashed, style) => bits | (Number(isDashed) << style),
      0
    )
    if (this.glyphs?.family === theme.font) return
    this.glyphs = new Glyphs(theme.font)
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
    if (this.screen?.fits(this.width, this.height)) return
    if (this.lastScreen) this.screen?.dispose()
    else this.lastScreen = this.screen
    const screen = (this.screen = new Screen(this.gpu, this.width, this.height))
    const { canvas } = screen
    canvas.style.width = `${canvas.width / density}px`
    canvas.style.height = `${canvas.height / density}px`
    this.element.append(canvas)
    this.depth?.destroy()
    this.depth = this.device.createTexture({
      size: [canvas.width, canvas.height],
      format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    })
    this.depthView = this.depth.createView()
  }

  draw(scene: Scene): boolean {
    const { screen, glyphs, device, programs, graph } = this
    if (!screen || !glyphs) return false
    this.layoutTexts(glyphs)
    this.upload()
    const isSharp = this.pickAtlas(scene, glyphs)
    this.writeSettings(scene, isSharp)
    const count = this.cull(scene)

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
    this.graph.unwatch(this.changes)
    this.screen?.dispose()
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
    const { first, last } = this.changedLetters
    if (this.letters.fit(this.letter)) queue.writeBuffer(this.letters.buffer, 0, this.letter)
    else if (last > first)
      queue.writeBuffer(
        this.letters.buffer,
        first * GLYPH * 4,
        this.letter,
        first * GLYPH,
        (last - first) * GLYPH
      )
    this.changedLetters.first = Infinity
    this.changedLetters.last = 0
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

  /** One call to draw for all visible nodes whose glyphs are close to each other in memory. */
  private drawLetters(pass: GPURenderPassEncoder, count: number, scale: number): void {
    const { shown, firstLetter, letterCount } = this
    const end = scale < HEADERS_SCALE ? this.shownFrames : count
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

  private layoutTexts(glyphs: Glyphs): void {
    const { list, count } = this.changes.contents
    for (let at = 0; at < count; at++) this.layoutText(list[at]!, glyphs)
  }

  private written = 0

  private layoutText(node: number, glyphs: Glyphs): void {
    const { graph } = this
    if (node >= this.firstLetter.length) {
      this.firstLetter = grown(this.firstLetter, node + 1)
      this.letterCount = grown(this.letterCount, node + 1)
      this.letterRoom = grown(this.letterRoom, node + 1)
    }
    const isLive = graph.isLive(node)
    const rows = isLive ? graph.rowCount[node]! : 0
    const firstRow = graph.firstRow[node]!
    let needed = 0
    for (let row = firstRow; row < firstRow + rows; row++)
      needed +=
        graph.strings.text(graph.label[row]!).length +
        graph.strings.text(graph.detail[row]!).length +
        2
    const room = this.letterRoom[node]!
    if (needed > room || !isLive) {
      const next = needed ? Math.max(8, Ranges.sizeFor(needed)) : 0
      if (room) this.letterRanges.release(this.firstLetter[node]!, room)
      this.firstLetter[node] = next ? this.letterRanges.take(next) : 0
      this.letterRoom[node] = next
      if (this.letterRanges.end * GLYPH > this.letter.length)
        this.letter = grown(this.letter, this.letterRanges.end * GLYPH)
    }
    const first = this.firstLetter[node]!
    const before = needed > room ? 0 : this.letterCount[node]!
    this.written = first
    const isFrame = graph.hasFlag(node, FRAME)
    const width = graph.box[node * 4 + 2]!
    const header = isFrame ? FRAME_HEADER : HEADER
    for (let index = 0; index < rows; index++) {
      const row = firstRow + index
      const top = index ? header + (index - 0.5) * ROW : header / 2
      const small = index ? SMALL : 0
      const label = graph.strings.text(graph.label[row]!)
      const detail = graph.strings.text(graph.detail[row]!)
      // Both get what they need, but the detail at most half of the row.
      let used = 0
      if (detail) {
        const count = glyphs.layout(
          detail,
          0,
          (width - TEXT_INSET * 2) * (label ? 0.55 : 1),
          this.line
        )
        used = glyphs.width
        this.write(node, count, width - TEXT_INSET - used, top, MUTED | small, glyphs)
        used += 8
      }
      const weight = index ? 0 : BOLD
      const count = glyphs.layout(label, weight, width - TEXT_INSET * 2 - used, this.line)
      this.write(node, count, TEXT_INSET, top, (index ? MUTED : TEXT) | small, glyphs)
    }
    const count = this.written - first
    if (before > count) this.letter.fill(0, this.written * GLYPH, (first + before) * GLYPH)
    this.letterCount[node] = count
    const { changedLetters } = this
    changedLetters.first = Math.min(changedLetters.first, first)
    changedLetters.last = Math.max(changedLetters.last, first + Math.max(count, before))
  }

  private write(
    node: number,
    count: number,
    left: number,
    middle: number,
    paint: number,
    glyphs: Glyphs
  ): void {
    const { letter, line } = this
    const top = Math.round((middle + FONT_SIZE * 0.36) * PARTS) << 16
    let at = this.written * GLYPH
    for (let index = 0; index < count; index++) {
      const glyph = line[index]!
      letter[at++] = node | (paint << SLOT_BITS)
      letter[at++] = Math.max(0, Math.round(left * PARTS)) | top
      letter[at++] = glyph
      left += glyphs.advances[glyph]!
    }
    this.written += count
  }
}

let colorContext: CanvasRenderingContext2D | null = null

/** Any CSS color, multiplied with its opacity as the GPU blends it. */
function readColor(color: string): [number, number, number, number] {
  colorContext ??= Object.assign(document.createElement('canvas'), {
    width: 1,
    height: 1
  }).getContext('2d', { willReadFrequently: true })!
  colorContext.clearRect(0, 0, 1, 1)
  colorContext.fillStyle = color
  colorContext.fillRect(0, 0, 1, 1)
  const [red, green, blue, alpha] = colorContext.getImageData(0, 0, 1, 1).data as unknown as [
    number,
    number,
    number,
    number
  ]
  const opacity = alpha / 255
  return [(red / 255) * opacity, (green / 255) * opacity, (blue / 255) * opacity, opacity]
}
