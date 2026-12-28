import { AFTER_LABEL, runEnd, runRole } from '../language/tokens'
import { labelColumns, type Label } from '../view/labels'
import { BACKGROUND, LABEL, MOST_COLORS, PALETTE } from '../view/palette'
import type { Row } from '../view/row'
import type { Surface, SurfaceMetrics } from '../view/surface'
import { GLYPH_OFFSET, GlyphAtlas, SUBPIXELS } from './atlas'
import {
  COLORS,
  FRAME_HEADER,
  FRAME_SIZE,
  glyphWidth,
  MAX_ROWS,
  SETTINGS_SIZE,
  SHADER
} from './shader'

/** Bytes per box: left, top, width and height with 16 bits each, then the glyph and the paint. */
const BOX_SIZE = 16
/** 32-bit numbers per glyph: where it is in its row and its color in the lowest byte, the glyph. */
const GLYPH_FIELDS = 2
/** Rows up to this length are prepared whole; longer ones only around the visible columns. */
const LONGEST_WHOLE_ROW = 256
/** Columns that are prepared on both sides of those that are visible. */
const COLUMNS_AHEAD = 64
/** Where rows are that the frame does not show. */
const HIDDEN = -32_768
const TAB = 9
const SPACE = 32
const ZERO = 48

/** The clusters of a row whose characters differ in width. */
interface RowLayout {
  readonly text: string
  readonly labels: readonly Label[]
  readonly clusters: readonly string[]
  /** Offset in the text and horizontal place of each cluster, and of the end. Labels are in front. */
  readonly offsets: Int32Array
  readonly lefts: Float64Array
}

/**
 * Draws the editor with WebGPU.
 *
 * Every row has a slot in a buffer on the GPU, where its glyphs stay for as long as its text does.
 * So scrolling only sends the places of the rows, and typing only the glyphs of one row.
 */
export class GpuSurface implements Surface {
  readonly element = document.createElement('canvas')
  scale = 0

  private readonly context: GPUCanvasContext
  private readonly layout: GPUBindGroupLayout
  private readonly boxPipeline: GPURenderPipeline
  private readonly glyphPipeline: GPURenderPipeline
  private readonly settings: GPUBuffer
  private readonly atlas: GlyphAtlas
  private readonly target: GPURenderPassColorAttachment
  private readonly pass: GPURenderPassDescriptor
  private isDisposed = false

  /** Everything that changes with a frame, sent at once: the places of the rows, then the boxes. */
  private frame = new Int32Array((FRAME_SIZE + 512 * BOX_SIZE) / 4)
  /** The same memory for the 16-bit numbers of boxes. */
  private frame16 = new Int16Array(this.frame.buffer)
  private frameBuffer: GPUBuffer
  private bindings: GPUBindGroup
  private boundTexture: GPUTexture | undefined
  private boxes = 0
  private boxesBelowText = 0
  /** Slots up to the last one that the frame shows. */
  private slots = 0
  private left = 0

  private glyphs: Int32Array<ArrayBuffer>
  private glyphBuffer: GPUBuffer
  private slotCapacity = 64
  private glyphsPerRow = 96
  /** Slots whose glyphs changed since the last frame. */
  private changedFrom = Infinity
  private changedTo = 0
  /** By slot: how many glyphs it has, and which part of the row they cover, in device pixels. */
  private readonly counts = new Int32Array(MAX_ROWS)
  private readonly coveredFrom = new Float64Array(MAX_ROWS)
  private readonly coveredTo = new Float64Array(MAX_ROWS)
  /** Rows that were prepared in another generation have outdated glyphs. */
  private generation = 1

  private metrics: SurfaceMetrics = {
    width: 0,
    height: 0,
    charWidth: 8,
    lineHeight: 20,
    tabSize: 4
  }
  private layouts = new WeakMap<Row, RowLayout>()
  private host: HTMLElement | undefined
  /** Colors that are not in the palette, by their CSS. */
  private readonly colors = new Map<string, number>()
  private readonly segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

  /** Returns null where WebGPU is not available. `onLost` runs when the GPU stops working. */
  static async create(onLost?: () => void): Promise<GpuSurface | null> {
    if (typeof navigator === 'undefined' || !navigator.gpu) return null
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return null
    const device = await adapter.requestDevice()
    const surface = new GpuSurface(device)
    // WebKit gives the same reason for a crash as for `destroy`, so the reason is no help.
    void device.lost.then(() => surface.isDisposed || onLost?.())
    return surface
  }

  private constructor(private readonly device: GPUDevice) {
    this.element.className = 'salp-code-surface'
    this.element.setAttribute('aria-hidden', 'true')
    this.context = this.element.getContext('webgpu')!
    const format = navigator.gpu.getPreferredCanvasFormat()
    this.context.configure({ device, format, alphaMode: 'opaque' })
    this.atlas = new GlyphAtlas(device)
    const { VERTEX, FRAGMENT } = GPUShaderStage
    this.layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: VERTEX | FRAGMENT, buffer: {} },
        { binding: 1, visibility: FRAGMENT, texture: {} },
        { binding: 2, visibility: VERTEX, buffer: {} }
      ]
    })
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] })
    const module = device.createShaderModule({ code: SHADER })
    const createPipeline = (
      entryPoint: string,
      arrayStride: number,
      attributes: GPUVertexAttribute[]
    ) =>
      device.createRenderPipeline({
        layout,
        vertex: {
          module,
          entryPoint,
          buffers: [{ arrayStride, stepMode: 'instance', attributes }]
        },
        fragment: {
          module,
          targets: [
            {
              format,
              blend: {
                color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
                alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
              }
            }
          ]
        },
        primitive: { topology: 'triangle-strip' }
      })
    this.boxPipeline = createPipeline('box', BOX_SIZE, [
      { shaderLocation: 0, offset: 0, format: 'sint16x4' },
      { shaderLocation: 1, offset: 8, format: 'uint32' },
      { shaderLocation: 2, offset: 12, format: 'uint32' }
    ])
    this.glyphPipeline = createPipeline('glyph', GLYPH_FIELDS * 4, [
      { shaderLocation: 0, offset: 0, format: 'sint32' },
      { shaderLocation: 1, offset: 4, format: 'uint32' }
    ])
    this.settings = device.createBuffer({
      size: SETTINGS_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    })
    this.frameBuffer = this.createBuffer(this.frame)
    this.bindings = this.bind()
    this.glyphs = this.createGlyphs()
    this.glyphBuffer = this.createBuffer(this.glyphs)
    // Reused for every frame, with the view that the frame draws to.
    this.target = { view: this.atlas.texture.createView(), loadOp: 'clear', storeOp: 'store' }
    this.pass = { colorAttachments: [this.target] }
  }

  configure(host: HTMLElement, metrics: SurfaceMetrics): void {
    this.metrics = metrics
    this.scale = devicePixelRatio
    const { element, scale } = this
    element.style.width = `${metrics.width}px`
    element.style.height = `${metrics.height}px`
    element.width = Math.max(1, Math.round(metrics.width * scale))
    element.height = Math.max(1, Math.round(metrics.height * scale))
    this.atlas.configure(getComputedStyle(host), metrics.lineHeight, scale)
    // Widths and glyphs depend on the font.
    this.layouts = new WeakMap()
    this.generation++
    const settings = new Float32Array(SETTINGS_SIZE / 4)
    settings[0] = element.width
    settings[1] = element.height
    settings[2] = this.atlas.height
    settings[3] = Math.max(1, Math.round(scale))
    PALETTE.forEach((name, index) =>
      settings.set(readColor(host, `var(--salp-code-${name})`), 4 + index * 4)
    )
    this.host = host
    this.colors.clear()
    this.device.queue.writeBuffer(this.settings, 0, settings)
    const [r, g, b, a] = settings.subarray(4 + BACKGROUND * 4)
    this.target.clearValue = { r: r!, g: g!, b: b!, a: a! }
  }

  begin(left: number): void {
    // Glyphs of the last frame did not fit. Those of this one get the whole atlas.
    if (this.atlas.overflowed) {
      this.atlas.reset()
      this.generation++
    }
    this.left = left * this.scale
    this.frame.fill(HIDDEN, FRAME_HEADER, FRAME_HEADER + this.slots)
    this.boxes = this.boxesBelowText = this.slots = 0
  }

  box(paint: number, left: number, top: number, width: number, height: number): void {
    const { scale, element } = this
    // Clipped to the surface, because selections in long lines exceed 16 bits.
    const x = Math.max(0, Math.round(left * scale))
    const y = Math.max(0, Math.round(top * scale))
    const right = Math.min(element.width, Math.round((left + width) * scale))
    const bottom = Math.min(element.height, Math.round((top + height) * scale))
    if (right > x && bottom > y) this.addBox(x, y, right - x, bottom - y, 0, paint)
  }

  row(row: Row, top: number): void {
    const { slot } = row
    // Only a screen with more than a thousand lines would get here.
    if (slot >= MAX_ROWS) return
    this.boxesBelowText = this.boxes
    const from = -this.left - row.firstColumn * this.metrics.charWidth * this.scale
    const to = from + this.element.width
    if (
      row.prepared !== this.generation ||
      from < this.coveredFrom[slot]! ||
      to > this.coveredTo[slot]!
    )
      this.prepare(row, from, to)
    this.frame[FRAME_HEADER + slot] = Math.round(top * this.scale)
    if (slot >= this.slots) this.slots = slot + 1
  }

  number(value: number, right: number, top: number, color: number): void {
    const { atlas } = this
    const advance = this.metrics.charWidth * this.scale
    const y = Math.round(top * this.scale)
    for (let x = right * this.scale - advance; value > 0; x -= advance) {
      const place = Math.round(x * SUBPIXELS)
      const digit = value % 10
      const glyph = atlas.character(ZERO + digit, place % SUBPIXELS)
      const left = Math.floor(place / SUBPIXELS) + GLYPH_OFFSET
      if (glyph) this.addBox(left, y, glyphWidth(glyph), atlas.height, glyph, color)
      value = (value - digit) / 10
    }
  }

  text(text: string, left: number, top: number, color: number): void {
    const { scale, atlas } = this
    for (const { segment } of this.segmenter.segment(text)) {
      const glyph = atlas.cluster(segment)
      const x = Math.round(left * scale) + GLYPH_OFFSET
      if (glyph && segment !== ' ')
        this.addBox(x, Math.round(top * scale), glyphWidth(glyph), atlas.height, glyph, color)
      left += atlas.advance(segment)
    }
  }

  color(css: string): number {
    const known = this.colors.get(css)
    if (known !== undefined) return known
    // With too many, the first ones are replaced. A screen does not show that many.
    const color = MOST_COLORS + (this.colors.size % (COLORS - MOST_COLORS))
    for (const [old, index] of this.colors) if (index === color) this.colors.delete(old)
    this.colors.set(css, color)
    const values = new Float32Array(readColor(this.host!, css))
    this.device.queue.writeBuffer(this.settings, 16 + color * 16, values)
    return color
  }

  end(): void {
    const { device, frame, glyphs, target, slots, boxes, boxesBelowText } = this
    const { queue } = device
    this.atlas.flush()
    frame[0] = Math.round(this.left)
    frame[1] = this.glyphsPerRow
    const isLarger = this.frameBuffer.size < frame.byteLength
    if (isLarger) {
      this.frameBuffer.destroy()
      this.frameBuffer = this.createBuffer(frame)
    }
    if (isLarger || this.boundTexture !== this.atlas.texture) this.bindings = this.bind()
    queue.writeBuffer(this.frameBuffer, 0, frame, 0, (FRAME_SIZE + boxes * BOX_SIZE) / 4)
    if (this.changedTo > this.changedFrom) {
      const rowSize = this.glyphsPerRow * GLYPH_FIELDS
      const from = this.changedFrom * rowSize
      queue.writeBuffer(this.glyphBuffer, from * 4, glyphs, from, this.changedTo * rowSize - from)
      this.changedFrom = Infinity
      this.changedTo = 0
    }
    target.view = this.context.getCurrentTexture().createView()
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass(this.pass)
    pass.setBindGroup(0, this.bindings)
    if (boxesBelowText) {
      pass.setPipeline(this.boxPipeline)
      pass.setVertexBuffer(0, this.frameBuffer, FRAME_SIZE)
      pass.draw(4, boxesBelowText)
    }
    pass.setPipeline(this.glyphPipeline)
    pass.setVertexBuffer(0, this.glyphBuffer)
    pass.draw(4, slots * this.glyphsPerRow)
    pass.setPipeline(this.boxPipeline)
    pass.setVertexBuffer(0, this.frameBuffer, FRAME_SIZE)
    pass.draw(4, boxes - boxesBelowText, 0, boxesBelowText)
    pass.end()
    queue.submit([encoder.finish()])
  }

  /** Whether the frame lacks glyphs and has to be drawn again. */
  get incomplete(): boolean {
    return this.atlas.overflowed
  }

  xOf(row: Row, offset: number): number {
    const { offsets, lefts } = this.layoutOf(row)
    const { charWidth } = this.metrics
    let index = 0
    while (index + 1 < offsets.length && offsets[index + 1]! <= offset) index++
    let left = lefts[index]!
    // The caret goes in front of labels.
    row.labels.forEach((label, at) => {
      if (row.labelOffsets[at] === offsets[index]) left -= labelColumns(label) * charWidth
    })
    return left
  }

  dispose(): void {
    this.isDisposed = true
    this.element.remove()
    this.device.destroy()
  }

  private createBuffer(content: Int32Array): GPUBuffer {
    return this.device.createBuffer({
      size: content.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    })
  }

  private bind(): GPUBindGroup {
    this.boundTexture = this.atlas.texture
    return this.device.createBindGroup({
      layout: this.layout,
      entries: [
        { binding: 0, resource: { buffer: this.settings } },
        { binding: 1, resource: this.boundTexture.createView() },
        { binding: 2, resource: { buffer: this.frameBuffer, size: FRAME_SIZE } }
      ]
    })
  }

  private addBox(
    x: number,
    y: number,
    width: number,
    height: number,
    glyph: number,
    paint: number
  ): void {
    const at = FRAME_SIZE + this.boxes++ * BOX_SIZE
    if (at + BOX_SIZE > this.frame.byteLength) {
      const larger = new Int32Array(this.frame.length * 2)
      larger.set(this.frame)
      this.frame = larger
      this.frame16 = new Int16Array(larger.buffer)
    }
    const { frame16 } = this
    const at16 = at >> 1
    frame16[at16] = x
    frame16[at16 + 1] = y
    frame16[at16 + 2] = width
    frame16[at16 + 3] = height
    this.frame[(at >> 2) + 2] = glyph
    this.frame[(at >> 2) + 3] = paint
  }

  private createGlyphs(): Int32Array<ArrayBuffer> {
    return new Int32Array(this.slotCapacity * this.glyphsPerRow * GLYPH_FIELDS)
  }

  /** Makes room for more slots, or for more glyphs in each. */
  private enlarge(slotCapacity: number, glyphsPerRow: number): void {
    const { glyphs: old, slotCapacity: oldCapacity } = this
    const oldSize = this.glyphsPerRow * GLYPH_FIELDS
    const size = glyphsPerRow * GLYPH_FIELDS
    this.slotCapacity = slotCapacity
    this.glyphsPerRow = glyphsPerRow
    this.glyphs = this.createGlyphs()
    for (let slot = 0; slot < oldCapacity; slot++)
      this.glyphs.set(old.subarray(slot * oldSize, (slot + 1) * oldSize), slot * size)
    this.glyphBuffer.destroy()
    this.glyphBuffer = this.createBuffer(this.glyphs)
    this.changedFrom = 0
    this.changedTo = slotCapacity
  }

  /** Writes the glyphs of a row to its slot, at least those between two places in the row. */
  private prepare(row: Row, visibleFrom: number, visibleTo: number): void {
    const { scale, atlas, metrics } = this
    const { slot, text, painted } = row
    if (slot >= this.slotCapacity) this.enlarge(this.slotCapacity * 2, this.glyphsPerRow)
    const advance = metrics.charWidth * scale
    const isWhole = text.length <= LONGEST_WHOLE_ROW
    const from = isWhole ? -Infinity : visibleFrom - COLUMNS_AHEAD * advance
    const to = isWhole ? Infinity : visibleTo + COLUMNS_AHEAD * advance
    row.prepared = this.generation
    this.coveredFrom[slot] = from
    this.coveredTo[slot] = to
    this.changedFrom = Math.min(this.changedFrom, slot)
    this.changedTo = Math.max(this.changedTo, slot + 1)

    // Places in long lines may exceed 24 bits. They wrap around, and so does the subtraction of
    // the scroll position on the GPU, which makes the result right again.
    const origin = Math.round(row.firstColumn * advance) + GLYPH_OFFSET
    const { glyphs } = this
    const first = slot * this.glyphsPerRow * GLYPH_FIELDS
    let at = first
    const end = first + this.glyphsPerRow * GLYPH_FIELDS
    const runs = painted.data
    let run = 0
    let runEndsAt = painted.length ? runEnd(runs[0]!) : 0
    const layout = row.measurable ? undefined : this.layoutOf(row)
    const length = layout ? layout.clusters.length : text.length
    // Without tabs, the first character in the range can be computed.
    let index = layout || row.hasTabs || isWhole ? 0 : Math.max(0, Math.floor(from / advance))
    const { labels, labelOffsets } = row
    let label = 0
    const hasLabels = labels.length > 0
    let column = index
    for (; index <= length; index++) {
      const isEnd = index === length
      while (hasLabels && label < labels.length) {
        const place = layout ? layout.offsets[index]! : index
        if (labelOffsets[label]! > place) break
        const { text: content } = labels[label]!
        // In a layout, the place behind the last of the labels is known.
        const width = labelColumns(labels[label]!)
        let left = column * advance
        if (layout) {
          left = layout.lefts[index]! * scale
          for (let next = label; next < labels.length && labelOffsets[next]! <= place; next++)
            left -= labelColumns(labels[next]!) * advance
        }
        for (const { segment } of this.segmenter.segment(content)) {
          const glyph = segment === ' ' ? 0 : atlas.cluster(segment)
          if (glyph && at === end) return this.prepareLarger(row, visibleFrom, visibleTo)
          if (glyph) {
            glyphs[at++] = ((origin + Math.round(left)) << 8) | LABEL
            glyphs[at++] = glyph
          }
          left += atlas.advance(segment) * scale
        }
        column += width
        label++
      }
      if (isEnd) break
      let glyph: number
      let left: number
      let offset = index
      if (layout) {
        const cluster = layout.clusters[index]!
        left = Math.round(layout.lefts[index]! * scale)
        if (left > to) break
        if (left < from || cluster <= ' ') continue
        offset = layout.offsets[index]!
        glyph = atlas.cluster(cluster)
      } else {
        const code = text.charCodeAt(index)
        if (code === TAB) {
          column += metrics.tabSize - (column % metrics.tabSize)
          continue
        }
        // The closest of the positions in a pixel that the atlas has.
        const place = Math.round(column++ * advance * SUBPIXELS)
        left = Math.floor(place / SUBPIXELS)
        if (left > to) break
        if (code === SPACE || left < from) continue
        glyph = atlas.character(code, place % SUBPIXELS)
      }
      if (!glyph) continue
      while (offset >= runEndsAt) runEndsAt = runEnd(runs[++run]!)
      if (at === end) return this.prepareLarger(row, visibleFrom, visibleTo)
      glyphs[at++] = ((origin + left) << 8) | (runRole(runs[run]!) & ~AFTER_LABEL)
      glyphs[at++] = glyph
    }
    const count = at - first
    if (count < this.counts[slot]!) glyphs.fill(0, at, first + this.counts[slot]!)
    this.counts[slot] = count
  }

  /** Starts over with more room for glyphs, which is rare enough to be simple. */
  private prepareLarger(row: Row, visibleFrom: number, visibleTo: number): void {
    this.enlarge(this.slotCapacity, this.glyphsPerRow * 2)
    this.prepare(row, visibleFrom, visibleTo)
  }

  private layoutOf(row: Row): RowLayout {
    const known = this.layouts.get(row)
    if (known?.text === row.text && known.labels === row.labels) return known
    const { charWidth, tabSize } = this.metrics
    const clusters: string[] = []
    const offsets: number[] = []
    const lefts: number[] = []
    let left = 0
    let label = 0
    const skipLabels = (offset: number) => {
      for (; label < row.labels.length && row.labelOffsets[label]! <= offset; label++)
        left += labelColumns(row.labels[label]!) * charWidth
    }
    for (const { segment, index } of this.segmenter.segment(row.text)) {
      skipLabels(index)
      clusters.push(segment)
      offsets.push(index)
      lefts.push(left)
      if (segment === '\t') {
        const stop = tabSize * charWidth
        left = (Math.floor(left / stop + 0.001) + 1) * stop
      } else left += this.atlas.advance(segment)
    }
    skipLabels(row.text.length)
    offsets.push(row.text.length)
    lefts.push(left)
    const layout = {
      text: row.text,
      labels: row.labels,
      clusters,
      offsets: Int32Array.from(offsets),
      lefts: Float64Array.from(lefts)
    }
    this.layouts.set(row, layout)
    return layout
  }
}

const colorCanvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!

/** A color of the page with its red, green and blue multiplied by its alpha. */
function readColor(host: HTMLElement, css: string): [number, number, number, number] {
  const probe = document.createElement('i')
  probe.style.color = css
  host.append(probe)
  colorCanvas.clearRect(0, 0, 1, 1)
  colorCanvas.fillStyle = getComputedStyle(probe).color
  colorCanvas.fillRect(0, 0, 1, 1)
  probe.remove()
  const [red, green, blue, alpha] = colorCanvas.getImageData(0, 0, 1, 1).data
  const opacity = alpha! / 255
  return [(red! / 255) * opacity, (green! / 255) * opacity, (blue! / 255) * opacity, opacity]
}
