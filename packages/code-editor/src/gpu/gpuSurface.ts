import { runEnd, runRole } from '../language/tokens'
import type { Row } from '../view/rows'
import { PALETTE, type Surface, type SurfaceMetrics } from '../view/surface'
import { GLYPH_OFFSET, GlyphAtlas, SUBPIXELS } from './atlas'
import { SHADER, UNIFORM_SIZE } from './shader'

/**
 * 16-bit numbers per rectangle: left, top, width, height, then the place in the atlas, the color
 * and the kind of glyph, with 0 for a plain box.
 */
const FIELDS = 8
const SOLID = 0
const TAB = 9
const ZERO = 48

/** The clusters of a row whose characters differ in width. */
interface RowLayout {
  readonly text: string
  readonly clusters: readonly string[]
  /** Offset in the text and horizontal place of each cluster, and of the end. */
  readonly offsets: Int32Array
  readonly lefts: Float64Array
}

/** Draws the editor with WebGPU: one draw call per frame, with one small record per character. */
export class GpuSurface implements Surface {
  readonly element = document.createElement('canvas')
  scale = 0

  private readonly context: GPUCanvasContext
  private readonly pipeline: GPURenderPipeline
  private readonly uniforms: GPUBuffer
  private readonly bindings: GPUBindGroup
  private readonly atlas: GlyphAtlas
  private records = new Int16Array(4096 * FIELDS)
  private buffer: GPUBuffer
  private count = 0
  private isDisposed = false
  private metrics: SurfaceMetrics = {
    width: 0,
    height: 0,
    charWidth: 8,
    lineHeight: 20,
    tabSize: 4
  }
  private readonly layouts = new WeakMap<Row, RowLayout>()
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
    const module = device.createShaderModule({ code: SHADER })
    this.pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: {
        module,
        buffers: [
          {
            arrayStride: FIELDS * 2,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 0, offset: 0, format: 'sint16x4' },
              { shaderLocation: 1, offset: 8, format: 'uint16x4' }
            ]
          }
        ]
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
    this.uniforms = device.createBuffer({
      size: UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    })
    this.bindings = device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniforms } },
        { binding: 1, resource: this.atlas.texture.createView() }
      ]
    })
    this.buffer = this.createBuffer()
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
    const uniforms = new Float32Array(UNIFORM_SIZE / 4)
    uniforms[0] = element.width
    uniforms[1] = element.height
    PALETTE.forEach((name, index) => {
      if (name) uniforms.set(readColor(host, `--salp-code-${name}`), 4 + index * 4)
    })
    this.device.queue.writeBuffer(this.uniforms, 0, uniforms)
  }

  begin(): void {
    // Glyphs of the last frame did not fit. Those of this one get the whole atlas.
    if (this.atlas.overflowed) this.atlas.reset()
    this.count = 0
  }

  box(color: number, left: number, top: number, width: number, height: number): void {
    const { scale, element } = this
    // Clipped to the surface, because selections in long lines exceed 16 bits.
    const x = Math.max(0, Math.round(left * scale))
    const y = Math.max(0, Math.round(top * scale))
    const right = Math.min(element.width, Math.round((left + width) * scale))
    const bottom = Math.min(element.height, Math.round((top + height) * scale))
    if (right > x && bottom > y) this.record(x, y, right - x, bottom - y, 0, 0, color, SOLID)
  }

  row(row: Row, left: number, top: number): void {
    const { scale, atlas, metrics } = this
    const { text, painted } = row
    const y = Math.round(top * scale)
    const visibleEnd = this.element.width
    let run = 0
    let runEndsAt = painted.length ? runEnd(painted.data[0]!) : 0
    if (!row.measurable) {
      const { clusters, offsets, lefts } = this.layoutOf(row)
      for (let index = 0; index < clusters.length; index++) {
        while (offsets[index]! >= runEndsAt && run + 1 < painted.length)
          runEndsAt = runEnd(painted.data[++run]!)
        const x = (left + lefts[index]!) * scale
        if (x > visibleEnd) return
        const cluster = clusters[index]!
        if (cluster > ' ')
          this.glyph(atlas.cluster(cluster), Math.round(x), y, runRole(painted.data[run]!))
      }
      return
    }
    const advance = metrics.charWidth * scale
    const origin = left * scale
    // Without tabs, the first visible character can be computed.
    let at = row.hasTabs ? 0 : Math.max(0, Math.floor(-origin / advance) - 1)
    let column = at
    for (; at < text.length; at++) {
      const code = text.charCodeAt(at)
      if (code === TAB) {
        column += metrics.tabSize - (column % metrics.tabSize)
        continue
      }
      const x = origin + column++ * advance
      if (x > visibleEnd) return
      if (code === 32) continue
      while (at >= runEndsAt) runEndsAt = runEnd(painted.data[++run]!)
      this.character(code, x, y, runRole(painted.data[run]!))
    }
  }

  number(value: number, right: number, top: number, color: number): void {
    const advance = this.metrics.charWidth * this.scale
    const y = Math.round(top * this.scale)
    for (let x = right * this.scale - advance; value > 0; x -= advance) {
      this.character(ZERO + (value % 10), x, y, color)
      value = Math.floor(value / 10)
    }
  }

  end(): void {
    const { device, records, count } = this
    if (this.buffer.size < records.byteLength) {
      this.buffer.destroy()
      this.buffer = this.createBuffer()
    }
    device.queue.writeBuffer(this.buffer, 0, records, 0, count * FIELDS)
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store'
        }
      ]
    })
    pass.setPipeline(this.pipeline)
    pass.setBindGroup(0, this.bindings)
    pass.setVertexBuffer(0, this.buffer)
    pass.draw(4, count)
    pass.end()
    device.queue.submit([encoder.finish()])
  }

  /** Whether the frame lacks glyphs and has to be drawn again. */
  get incomplete(): boolean {
    return this.atlas.overflowed
  }

  xOf(row: Row, offset: number): number {
    const { offsets, lefts } = this.layoutOf(row)
    let index = 0
    while (index + 1 < offsets.length && offsets[index + 1]! <= offset) index++
    return lefts[index]!
  }

  dispose(): void {
    this.isDisposed = true
    this.element.remove()
    this.device.destroy()
  }

  private createBuffer(): GPUBuffer {
    return this.device.createBuffer({
      size: this.records.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST
    })
  }

  private character(code: number, x: number, y: number, color: number): void {
    // The closest of the positions in a pixel that the atlas has.
    const position = Math.round(x * SUBPIXELS)
    const pixel = Math.floor(position / SUBPIXELS)
    this.glyph(this.atlas.character(code, position - pixel * SUBPIXELS), pixel, y, color)
  }

  private glyph(glyph: number, x: number, y: number, color: number): void {
    if (glyph < 0) return
    const { left, top, width, height, kind } = this.atlas
    this.record(
      x + GLYPH_OFFSET,
      y,
      width[glyph]!,
      height,
      left[glyph]!,
      top[glyph]!,
      color,
      kind[glyph]!
    )
  }

  private record(
    x: number,
    y: number,
    width: number,
    height: number,
    u: number,
    v: number,
    color: number,
    kind: number
  ): void {
    let at = this.count++ * FIELDS
    if (at === this.records.length) {
      const larger = new Int16Array(at * 2)
      larger.set(this.records)
      this.records = larger
    }
    const { records } = this
    records[at++] = x
    records[at++] = y
    records[at++] = width
    records[at++] = height
    records[at++] = u
    records[at++] = v
    records[at++] = color
    records[at] = kind
  }

  private layoutOf(row: Row): RowLayout {
    const known = this.layouts.get(row)
    if (known?.text === row.text) return known
    const { charWidth, tabSize } = this.metrics
    const clusters: string[] = []
    const offsets: number[] = []
    const lefts: number[] = []
    let left = 0
    for (const { segment, index } of this.segmenter.segment(row.text)) {
      clusters.push(segment)
      offsets.push(index)
      lefts.push(left)
      if (segment === '\t') {
        const stop = tabSize * charWidth
        left = (Math.floor(left / stop + 0.001) + 1) * stop
      } else left += this.atlas.advance(segment)
    }
    offsets.push(row.text.length)
    lefts.push(left)
    const layout = {
      text: row.text,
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
function readColor(host: HTMLElement, variable: string): [number, number, number, number] {
  const probe = document.createElement('i')
  probe.style.color = `var(${variable})`
  host.append(probe)
  colorCanvas.clearRect(0, 0, 1, 1)
  colorCanvas.fillStyle = getComputedStyle(probe).color
  colorCanvas.fillRect(0, 0, 1, 1)
  probe.remove()
  const [red, green, blue, alpha] = colorCanvas.getImageData(0, 0, 1, 1).data
  const opacity = alpha! / 255
  return [(red! / 255) * opacity, (green! / 255) * opacity, (blue! / 255) * opacity, opacity]
}
