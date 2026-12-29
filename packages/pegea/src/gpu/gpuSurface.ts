import { returnScreen, takeScreen, type Screen } from '@salpland/gpu'
import { graphemes } from '../text/columns'
import { AFTER_LABEL, runEnd, runRole } from '../language/tokens'
import { BoxList, drawFrame, SurfacePainter } from '../view/drawn'
import { labelColumns, type Label } from '../view/labels'
import type { EditorView } from '../view/editorView'
import type { Painter } from '../view/painter'
import { LABEL, MOST_COLORS, PALETTE } from '../view/palette'
import type { Row } from '../view/row'
import type { Canvas, Surface, SurfaceMetrics } from '../view/surface'
import { STYLED_OFFSET, GLYPH_OFFSET, SUBPIXELS, type GlyphAtlas } from './atlas'
import { releaseAtlas, useAtlas, type TextGpu } from './gpu'
import {
  BOX_SIZE,
  COLORS,
  FRAME_SIZE,
  GLYPH_FIELDS,
  glyphWidth,
  MAX_ROWS,
  SETTINGS_SIZE
} from './shader'

/** Rows up to this length are prepared whole; longer ones only around the visible columns. */
const LONGEST_WHOLE_ROW = 256
/** Columns that are prepared on both sides of those that are visible. */
const COLUMNS_AHEAD = 64
/** Where rows are that the frame does not show. */
const HIDDEN = -32_768
const TAB = 9
const SPACE = 32
const ZERO = 48
/** In the largest line number. */
const MOST_DIGITS = 10

/** The clusters of a row whose characters differ in width. */
interface RowLayout {
  text: string
  readonly labels: readonly Label[]
  readonly clusters: string[]
  /** Offset in the text and horizontal place of each cluster, and of the end. Labels are in front. */
  readonly offsets: number[]
  readonly lefts: number[]
}

/**
 * Draws the editor with WebGPU.
 *
 * Every row has a slot in a buffer on the GPU, where its glyphs stay for as long as its text does.
 * So scrolling only sends the places of the rows, and typing only the glyphs of one row.
 */
export class GpuSurface implements Surface, Canvas {
  readonly element = document.createElement('div')
  scale = 0

  /** Set with the size, before the first frame. */
  private screen!: Screen
  /** The one before, which stays visible until the current one can take its place. */
  #lastScreen: Screen | undefined
  private readonly device: GPUDevice
  readonly #settings: GPUBuffer
  /** Shared with other surfaces. Set with the font, before the first frame. */
  private atlas!: GlyphAtlas
  /** Reused for every frame, with the texture that the frame draws to. */
  private readonly target = {
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
    loadOp: 'clear',
    storeOp: 'store'
  } as unknown as GPURenderPassColorAttachment
  readonly #pass: GPURenderPassDescriptor = { colorAttachments: [this.target] }

  /** Everything that changes with a frame, sent at once: the places of the rows, then the boxes. */
  private frame = new Int32Array((FRAME_SIZE + 512 * BOX_SIZE) / 4)
  /** The same memory for the 16-bit numbers of boxes. */
  private frame16 = new Int16Array(this.frame.buffer)
  #frameBuffer: GPUBuffer
  #bindings: GPUBindGroup | undefined
  #boundTexture: GPUTexture | undefined
  private boxes = 0
  #boxesBelowText = 0
  #boxesBelowGutter = 0
  /** Where the text is cut off, in device pixels. */
  #visibleLeft = 0
  /** Slots up to the last one that the frame shows. */
  private slots = 0
  #left = 0

  private glyphs: Int32Array<ArrayBuffer>
  #glyphBuffer: GPUBuffer
  #slotCapacity = 64
  #glyphsPerRow = 72
  /** Slots whose glyphs changed since the last frame. */
  #changedFrom = Infinity
  #changedTo = 0
  /** By slot: how many glyphs it has, and which part of the row they cover, in device pixels. */
  readonly #counts: number[] = []
  readonly #coveredFrom: number[] = []
  readonly #coveredTo: number[] = []
  /** Rows that were prepared in another generation have outdated glyphs. */
  #generation = 1
  #atlasGeneration = 0

  private metrics!: SurfaceMetrics
  /** By slot, for rows whose characters differ in width. */
  readonly #layouts: (RowLayout | undefined)[] = []
  /** Where the digits of line numbers go, from the last one, and the place in a pixel of each. */
  readonly #digitLefts = new Int32Array(MOST_DIGITS)
  readonly #digitPlaces = new Int32Array(MOST_DIGITS)
  #digitsRight = NaN
  #host: HTMLElement | undefined
  /** Colors that are not in the palette, by their CSS. */
  readonly #colors = new Map<string, number>()
  #nextColor = MOST_COLORS

  open() {
    this.#layouts.length = 0
  }

  sibling() {
    return new GpuSurface(this.programs)
  }

  constructor(private readonly programs: TextGpu) {
    const { device } = programs.gpu
    this.device = device
    this.element.className = 'salp-code-surface'
    this.element.setAttribute('aria-hidden', 'true')
    this.element.style.overflow = 'hidden'
    this.#settings = device.createBuffer({
      size: SETTINGS_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    })
    this.#frameBuffer = this.#createBuffer(this.frame)
    this.glyphs = this.#createGlyphs()
    this.#glyphBuffer = this.#createBuffer(this.glyphs)
  }

  createPainter(dom: Painter): Painter {
    return new SurfacePainter(dom)
  }

  createBoxes(): BoxList {
    return new BoxList()
  }

  configure(host: HTMLElement, metrics: SurfaceMetrics): void {
    this.metrics = metrics
    this.scale = devicePixelRatio
    const { scale } = this
    const { atlas: old } = this
    // Resolve the probe and font in the same style pass, before changing the canvas.
    const settings = readColors(host, PALETTE)
    this.atlas = useAtlas(this.programs, getComputedStyle(host), metrics.lineHeight, scale)
    if (old) releaseAtlas(this.programs, old)
    this.#fitScreen()
    const { canvas } = this.screen
    // Widths and glyphs depend on the font.
    this.open()
    this.#digitsRight = NaN
    this.#generation++
    settings[0] = canvas.width
    settings[1] = canvas.height
    settings[2] = this.atlas.height
    settings[3] = Math.max(1, Math.round(scale))
    this.#host = host
    this.#colors.clear()
    this.device.queue.writeBuffer(this.#settings, 0, settings)
  }

  resize(): void {
    this.#fitScreen()
    const { canvas } = this.screen
    this.device.queue.writeBuffer(
      this.#settings,
      0,
      new Float32Array([canvas.width, canvas.height])
    )
  }

  #fitScreen(): void {
    const { element, metrics, scale, programs, screen: old } = this
    const width = Math.max(1, Math.round(metrics.width * scale))
    const height = Math.max(1, Math.round(metrics.height * scale))
    element.style.width = `${metrics.width}px`
    element.style.height = `${metrics.height}px`
    // It takes up no room, because what sticks to the top after it would start a screen further down.
    element.style.marginBottom = `${-metrics.height}px`
    if (!old?.fits(width, height)) {
      this.screen = takeScreen(programs.gpu, width, height)
      element.append(this.screen.canvas)
      if (old && old.isFilled && !this.screen.isFilled) {
        this.#lastScreen?.dispose()
        this.#lastScreen = old
      } else old?.dispose()
    }
    const { canvas } = this.screen
    canvas.style.width = `${canvas.width / scale}px`
    canvas.style.height = `${canvas.height / scale}px`
  }

  draw(view: EditorView): void {
    const { screen } = this
    const wasFilled = screen.isFilled
    drawFrame(this, view)
    if (wasFilled) return
    if (!screen.isFilled) return view.requestRender()
    void this.device.queue.onSubmittedWorkDone().then(() => {
      screen.show()
      if (screen !== this.screen) return
      this.#lastScreen?.dispose()
      this.#lastScreen = undefined
    })
  }

  begin(left: number, visibleLeft: number): void {
    // Glyphs of the last frame did not fit. Those of this one get the whole atlas.
    if (this.atlas.overflowed) this.atlas.reset()
    if (this.#atlasGeneration !== this.atlas.generation) {
      this.#atlasGeneration = this.atlas.generation
      this.#generation++
    }
    this.#left = left * this.scale
    this.#visibleLeft = Math.min(Math.round(visibleLeft * this.scale), this.screen.canvas.width)
    this.frame.fill(HIDDEN, MAX_ROWS - this.slots, MAX_ROWS)
    this.boxes = this.#boxesBelowText = this.#boxesBelowGutter = this.slots = 0
  }

  box(paint: number, left: number, top: number, width: number, height: number): void {
    const { scale } = this
    const { canvas } = this.screen
    // Clipped to the surface, because selections in long lines exceed 16 bits.
    const x = Math.max(0, Math.round(left * scale))
    const y = Math.max(0, Math.round(top * scale))
    const right = Math.min(canvas.width, Math.round((left + width) * scale))
    const bottom = Math.min(canvas.height, Math.round((top + height) * scale))
    if (right > x && bottom > y) this.#addBox(x, y, right - x, bottom - y, 0, paint)
  }

  row(row: Row, top: number): void {
    const { slot } = row
    // Only a screen with more than a thousand lines would get here.
    if (slot >= MAX_ROWS) return
    this.#boxesBelowText = this.boxes
    const from = -this.#left - row.firstColumn * this.metrics.charWidth * this.scale
    const to = from + this.metrics.width * this.scale
    if (
      row.prepared !== this.#generation ||
      from < this.#coveredFrom[slot]! ||
      to > this.#coveredTo[slot]!
    )
      this.#prepare(row, from, to)
    this.frame[MAX_ROWS - slot - 1] = Math.round(top * this.scale)
    if (slot >= this.slots) this.slots = slot + 1
  }

  gutter(): void {
    this.#boxesBelowGutter = this.boxes
  }

  number(value: number, right: number, top: number, color: number): void {
    if (right !== this.#digitsRight) this.#placeDigits(right)
    const { atlas } = this
    const digitLefts = this.#digitLefts
    const digitPlaces = this.#digitPlaces
    const face = atlas.face(0)
    const y = Math.round(top * this.scale)
    for (let index = 0; value > 0; index++) {
      const next = Math.floor(value / 10)
      const glyph = face.character(ZERO + value - next * 10, digitPlaces[index]!)
      if (glyph) this.#addBox(digitLefts[index]!, y, glyphWidth(glyph), atlas.height, glyph, color)
      value = next
    }
  }

  /** The numbers of all lines end at the same place. */
  #placeDigits(right: number): void {
    this.#digitsRight = right
    const advance = this.metrics.charWidth * this.scale
    for (let index = 0; index < MOST_DIGITS; index++) {
      const place = Math.round((right * this.scale - advance * (index + 1)) * SUBPIXELS)
      this.#digitLefts[index] = Math.floor(place / SUBPIXELS) + GLYPH_OFFSET
      this.#digitPlaces[index] = place & (SUBPIXELS - 1)
    }
  }

  text(text: string, left: number, top: number, color: number): void {
    const { scale, atlas } = this
    for (const { segment } of graphemes(text)) {
      const glyph = atlas.face(0).cluster(segment)
      const x = Math.round(left * scale) + GLYPH_OFFSET
      if (glyph && segment !== ' ')
        this.#addBox(x, Math.round(top * scale), glyphWidth(glyph), atlas.height, glyph, color)
      left += atlas.advance(segment)
    }
  }

  color(css: string): number {
    const known = this.#colors.get(css)
    if (known !== undefined) return known
    // With too many, the first ones are replaced. A screen does not show that many.
    const color = this.#nextColor
    this.#nextColor = color + 1 < COLORS ? color + 1 : MOST_COLORS
    for (const [old, index] of this.#colors) if (index === color) this.#colors.delete(old)
    this.#colors.set(css, color)
    const values = readColors(this.#host!, [css])
    this.device.queue.writeBuffer(this.#settings, 16 + color * 16, values)
    return color
  }

  end(): void {
    const { device, frame, glyphs, target, slots, boxes } = this
    const boxesBelowText = this.#boxesBelowText
    const { canvas } = this.screen
    const boxesInText = this.#boxesBelowGutter - boxesBelowText
    const { queue } = device
    this.atlas.flush()
    frame[MAX_ROWS] = Math.round(this.#left)
    frame[MAX_ROWS + 1] = this.#glyphsPerRow
    const isLarger = this.#frameBuffer.size < frame.byteLength
    if (isLarger) {
      this.#frameBuffer.destroy()
      this.#frameBuffer = this.#createBuffer(frame)
    }
    if (isLarger || this.#boundTexture !== this.atlas.texture) this.#bindings = this.#bind()
    // Row tops grow backwards from the header and boxes grow forwards.
    // Upload both in one write without sending the unused part of the uniform.
    const start = MAX_ROWS - slots
    queue.writeBuffer(
      this.#frameBuffer,
      start * 4,
      frame,
      start,
      (FRAME_SIZE + boxes * BOX_SIZE) / 4 - start
    )
    if (this.#changedTo > this.#changedFrom) {
      const from = this.#changedFrom
      queue.writeBuffer(this.#glyphBuffer, from * 4, glyphs, from, this.#changedTo - from)
      this.#changedFrom = Infinity
      this.#changedTo = 0
    }
    target.view = this.screen.nextTexture().createView()
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass(this.#pass)
    pass.setBindGroup(0, this.#bindings!)
    const visibleLeft = this.#visibleLeft
    pass.setScissorRect(visibleLeft, 0, canvas.width - visibleLeft, canvas.height)
    if (boxesBelowText) {
      pass.setPipeline(this.programs.boxPipeline)
      pass.setVertexBuffer(0, this.#frameBuffer, FRAME_SIZE)
      pass.draw(4, boxesBelowText)
    }
    pass.setPipeline(this.programs.glyphPipeline)
    pass.setVertexBuffer(0, this.#glyphBuffer)
    pass.draw(4, slots * this.#glyphsPerRow)
    pass.setPipeline(this.programs.boxPipeline)
    pass.setVertexBuffer(0, this.#frameBuffer, FRAME_SIZE)
    if (boxesInText) pass.draw(4, boxesInText, 0, boxesBelowText)
    pass.setScissorRect(0, 0, canvas.width, canvas.height)
    pass.draw(4, boxes - this.#boxesBelowGutter, 0, this.#boxesBelowGutter)
    pass.end()
    queue.submit([encoder.finish()])
  }

  /** Whether the frame lacks glyphs and has to be drawn again. */
  get incomplete(): boolean {
    return this.atlas.overflowed
  }

  xOf(row: Row, offset: number): number {
    const { offsets, lefts } = this.#layoutOf(row)
    const { charWidth } = this.metrics
    let index = 0
    for (let high = offsets.length - 1; index < high;) {
      const middle = (index + high + 1) >> 1
      if (offsets[middle]! <= offset) index = middle
      else high = middle - 1
    }
    let left = lefts[index]!
    // The caret goes in front of labels.
    const { labels, labelOffsets } = row
    for (let at = 0; at < labels.length; at++)
      if (labelOffsets[at] === offsets[index]) left -= labelColumns(labels[at]!) * charWidth
    return left
  }

  dispose(): void {
    this.element.remove()
    this.#lastScreen?.dispose()
    if (this.screen) returnScreen(this.programs.gpu, this.screen)
    this.#settings.destroy()
    this.#frameBuffer.destroy()
    this.#glyphBuffer.destroy()
    if (this.atlas) releaseAtlas(this.programs, this.atlas)
  }

  #createBuffer(content: Int32Array): GPUBuffer {
    return this.device.createBuffer({
      size: content.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    })
  }

  #bind(): GPUBindGroup {
    this.#boundTexture = this.atlas.texture
    return this.device.createBindGroup({
      layout: this.programs.layout,
      entries: [
        { binding: 0, resource: { buffer: this.#settings } },
        { binding: 1, resource: this.#boundTexture.createView() },
        { binding: 2, resource: { buffer: this.#frameBuffer, size: FRAME_SIZE } }
      ]
    })
  }

  #addBox(x: number, y: number, width: number, height: number, glyph: number, paint: number): void {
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

  #createGlyphs(): Int32Array<ArrayBuffer> {
    return new Int32Array(this.#slotCapacity * this.#glyphsPerRow * GLYPH_FIELDS)
  }

  /** Makes room for more slots, or for more glyphs in each. */
  #enlarge(slotCapacity: number, glyphsPerRow: number): void {
    const old = this.glyphs,
      oldCapacity = this.#slotCapacity
    const oldSize = this.#glyphsPerRow * GLYPH_FIELDS
    const size = glyphsPerRow * GLYPH_FIELDS
    this.#slotCapacity = slotCapacity
    this.#glyphsPerRow = glyphsPerRow
    this.glyphs = this.#createGlyphs()
    for (let slot = 0; slot < oldCapacity; slot++)
      this.glyphs.set(old.subarray(slot * oldSize, (slot + 1) * oldSize), slot * size)
    this.#glyphBuffer.destroy()
    this.#glyphBuffer = this.#createBuffer(this.glyphs)
    this.#changedFrom = 0
    this.#changedTo = oldCapacity * size
  }

  /** Writes the glyphs of a row to its slot, at least those between two places in the row. */
  #prepare(row: Row, visibleFrom: number, visibleTo: number): void {
    const { scale, atlas, metrics } = this
    const { slot, text, painted } = row
    if (slot >= this.#slotCapacity)
      this.#enlarge(Math.max(slot + 1, this.#slotCapacity * 2), this.#glyphsPerRow)
    const advance = metrics.charWidth * scale
    const isWhole = text.length <= LONGEST_WHOLE_ROW
    const from = isWhole ? -Infinity : visibleFrom - COLUMNS_AHEAD * advance
    const to = isWhole ? Infinity : visibleTo + COLUMNS_AHEAD * advance
    row.prepared = this.#generation
    this.#coveredFrom[slot] = from
    this.#coveredTo[slot] = to

    // Places in long lines may exceed 24 bits. They wrap around, and so does the subtraction of
    // the scroll position on the GPU, which makes the result right again.
    const origin = Math.round(row.firstColumn * advance) + GLYPH_OFFSET
    const { glyphs } = this
    const first = slot * this.#glyphsPerRow * GLYPH_FIELDS
    this.#changedFrom = Math.min(this.#changedFrom, first)
    let at = first
    const end = first + this.#glyphsPerRow * GLYPH_FIELDS
    const runs = painted.data
    let run = 0
    let role = painted.length ? runRole(runs[0]!) & ~AFTER_LABEL : 0
    const faces = metrics.styled ? metrics.faces : undefined
    const regular = atlas.face(0)
    let face = faces ? atlas.face(faces[role]!) : regular
    let shift = face === regular ? 0 : STYLED_OFFSET - GLYPH_OFFSET
    let runEndsAt = painted.length ? runEnd(runs[0]!) : 0
    const layout = row.measurable ? (this.#layouts[slot] = undefined) : this.#layoutOf(row)
    const length = layout ? layout.clusters.length : text.length
    const { labels, labelOffsets } = row
    const hasLabels = labels.length > 0
    // Without tabs and labels, the first character in the range can be computed.
    let index =
      layout || row.hasTabs || hasLabels || isWhole ? 0 : Math.max(0, Math.floor(from / advance))
    let label = 0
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
        for (const { segment } of graphemes(content)) {
          const glyph = segment === ' ' ? 0 : regular.cluster(segment)
          if (glyph && at === end) return this.#prepareLarger(row, visibleFrom, visibleTo)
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
      const offset = layout ? layout.offsets[index]! : index
      if (offset >= runEndsAt) {
        do runEndsAt = runEnd(runs[++run]!)
        while (offset >= runEndsAt)
        role = runRole(runs[run]!) & ~AFTER_LABEL
        if (faces) {
          face = atlas.face(faces[role]!)
          shift = face === regular ? 0 : STYLED_OFFSET - GLYPH_OFFSET
        }
      }
      if (layout) {
        const cluster = layout.clusters[index]!
        left = Math.round(layout.lefts[index]! * scale)
        if (left > to) break
        if (left < from || cluster <= ' ') continue
        glyph = face.cluster(cluster)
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
        glyph = face.character(code, place % SUBPIXELS)
      }
      if (!glyph) continue
      if (at === end) return this.#prepareLarger(row, visibleFrom, visibleTo)
      glyphs[at++] = ((origin + left + shift) << 8) | role
      glyphs[at++] = glyph
    }
    const oldEnd = first + (this.#counts[slot] ?? 0)
    if (at < oldEnd) glyphs.fill(0, at, oldEnd)
    this.#changedTo = Math.max(this.#changedTo, at, oldEnd)
    this.#counts[slot] = at - first
  }

  /** Starts over with more room for glyphs, which is rare enough to be simple. */
  #prepareLarger(row: Row, visibleFrom: number, visibleTo: number): void {
    this.#enlarge(this.#slotCapacity, this.#glyphsPerRow * 2)
    this.#prepare(row, visibleFrom, visibleTo)
  }

  #layoutOf(row: Row): RowLayout {
    const known = this.#layouts[row.slot]
    if (known?.text === row.text && known.labels === row.labels) return known
    const { charWidth, tabSize } = this.metrics
    const clusters = known?.clusters ?? []
    const offsets = known?.offsets ?? []
    const lefts = known?.lefts ?? []
    // Two printable ASCII characters always have a grapheme boundary.
    // Appending there cannot change any earlier cluster or label position.
    if (
      known &&
      !row.labels.length &&
      !known.labels.length &&
      row.text.length === known.text.length + 1 &&
      /[ -~]{2}$/.test(row.text) &&
      row.text.startsWith(known.text)
    ) {
      const n = clusters.length
      const char = row.text[known.text.length]!
      clusters[n] = char
      offsets[n + 1] = row.text.length
      lefts[n + 1] = lefts[n]! + this.atlas.advance(char)
      known.text = row.text
      return known
    }
    let n = 0
    let left = 0
    let label = 0
    const skipLabels = (offset: number) => {
      for (; label < row.labels.length && row.labelOffsets[label]! <= offset; label++)
        left += labelColumns(row.labels[label]!) * charWidth
    }
    for (const { segment, index } of graphemes(row.text)) {
      skipLabels(index)
      clusters[n] = segment
      offsets[n] = index
      lefts[n++] = left
      if (segment === '\t') {
        const stop = tabSize * charWidth
        left = (Math.floor(left / stop + 0.001) + 1) * stop
      } else left += this.atlas.advance(segment)
    }
    skipLabels(row.text.length)
    clusters.length = n
    offsets.length = lefts.length = n + 1
    offsets[n] = row.text.length
    lefts[n] = left
    const layout = {
      text: row.text,
      labels: row.labels,
      clusters,
      offsets,
      lefts
    }
    this.#layouts[row.slot] = layout
    return layout
  }
}

// One probe per page. Reuse the browser's parsed gradient across surfaces.
// Always read the computed result: identical variable names can have different
// values in neighbouring editors, including for light-dark() and currentColor.
let probe: HTMLElement | undefined
let paletteSize = 0
let resolved = ''
let previous: Float32Array<ArrayBuffer>

/** Colors of the page with premultiplied alpha. */
function readColors(host: HTMLElement, colors: readonly string[]): Float32Array<ArrayBuffer> {
  const palette = colors === PALETTE
  const node = palette ? (probe ??= document.createElement('i')) : document.createElement('i')
  if (!palette || paletteSize !== colors.length) {
    node.hidden = true
    if (palette) paletteSize = colors.length
    const mixes = colors.map(name => {
      const color = palette ? `var(--salp-code-${name}, gray)` : name
      return `color-mix(in srgb, ${color}, ${color})`
    })
    node.style.backgroundImage = `linear-gradient(${mixes.join()}, #000)`
  }
  host.append(node)
  const { backgroundImage } = getComputedStyle(node)
  node.remove()
  if (palette && previous?.length === (colors.length + 1) * 4 && resolved === backgroundImage)
    return previous
  // Reserve the header once. writeBuffer snapshots it for each surface.
  let at = palette ? 4 : 0
  const values = new Float32Array(at + colors.length * 4)
  for (const [, channels] of backgroundImage.matchAll(/color\(srgb ([^)]+)\)/g)) {
    const [red, green, blue, alpha = 1] = channels!
      .split(/[\s/]+/)
      .map(channel => Math.min(1, Math.max(0, parseFloat(channel) || 0)))
    values[at++] = red! * alpha
    values[at++] = green! * alpha
    values[at++] = blue! * alpha
    values[at++] = alpha
  }
  if (palette) {
    resolved = backgroundImage
    previous = values
  }
  return values
}
