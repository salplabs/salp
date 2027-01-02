import type { PixelRect } from '../pixelRegion'
import type { PaintPoint } from '../texturePaint'
import { compositeFrame } from '../sprite/composite'
import type { PackedColor } from '../sprite/packedColor'
import { clipRect } from '../sprite/tiledImage'
import type { Sprite } from '../sprite/sprite'
import type { Selection } from '../tools/selection'

/** Where the sprite sits on screen: its top-left corner in CSS pixels and CSS pixels per texel. */
export type Camera = Readonly<{ x: number; y: number; zoom: number }>

const MIN_ZOOM = 0.25
const MAX_ZOOM = 256

type RenderTheme = Readonly<{
  /** Around the sprite; neutral so colors read true. */
  backdrop: string
  checkerLight: string
  checkerDark: string
  grid: string
  border: string
  accent: string
}>

export const DARK_RENDER_THEME: RenderTheme = {
  backdrop: '#1d1d20',
  checkerLight: '#3a3a3f',
  checkerDark: '#2e2e33',
  grid: 'rgba(0,0,0,0.16)',
  border: 'rgba(255,255,255,0.14)',
  accent: '#7aa2ff'
}

export const LIGHT_RENDER_THEME: RenderTheme = {
  backdrop: '#8b8b90',
  checkerLight: '#d6d6da',
  checkerDark: '#c2c2c7',
  grid: 'rgba(0,0,0,0.14)',
  border: 'rgba(0,0,0,0.25)',
  accent: '#2f6bff'
}

/** Everything drawn on top of the pixels in one frame. */
export type RenderOverlays = {
  grid: boolean
  /** Outlines of the model's faces on the texture, in texels. */
  uv?: readonly PixelRect[]
  /** Draw the sprite's neighbours, to paint across seams of a tiling texture. */
  tileMode: boolean
  selection: Selection | null
  /** Marquee rectangle while dragging. */
  marquee: PixelRect | null
  /** Lasso outline while dragging, in texels. */
  lasso?: readonly PaintPoint[] | null
  /** Gradient guide while dragging, in texels. */
  gradient?: { from: PaintPoint; to: PaintPoint } | null
  /** Texels the brush would paint, drawn in its color. */
  brush: { points: readonly PaintPoint[]; color: PackedColor; erase: boolean } | null
  mirrorX: boolean
  mirrorY: boolean
}

type Layered = { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D }

/**
 * Changes how composited pixels look on screen without changing them, such
 * as a biome tint preview. Mutates `pixels` (row-major over `rect`) in place.
 */
export type DisplayFilter = (pixels: Uint32Array, rect: PixelRect) => void

/**
 * Draws a sprite frame into one canvas under a camera: pan and zoom are a
 * transform, never layout. The frame's pixels come from `compositeFrame` (the
 * same function saving uses) into an offscreen canvas, updated only in dirty
 * regions, and are scaled with smoothing off. Checkerboard, onion skins, tile
 * mode, grid, selection, brush preview and symmetry axes are drawn in the same
 * pass.
 */
export class SpriteRenderer {
  private readonly context: CanvasRenderingContext2D
  private frame: Layered | null = null
  private onion: { before: Layered | null; after: Layered | null } = { before: null, after: null }
  private before: string | null = null
  private after: string | null = null
  private sprite: Sprite | null = null
  private frameId: string | null = null
  private filter: DisplayFilter | null = null
  private outline: { selection: Selection; segments: Int32Array } | null = null
  private checkerCache: { light: string; dark: string; pattern: CanvasPattern | null } | null = null
  private width = 0
  private height = 0
  private ratio = 1
  camera: Camera = { x: 0, y: 0, zoom: 1 }
  theme: RenderTheme = DARK_RENDER_THEME
  /** Marching-ants phase in CSS pixels. */
  antsPhase = 0

  constructor(readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas 2D is not available')
    this.context = context
  }

  /** Match the canvas to its CSS size; returns whether it changed. */
  resize(cssWidth: number, cssHeight: number, ratio: number): boolean {
    const width = Math.max(1, Math.round(cssWidth * ratio))
    const height = Math.max(1, Math.round(cssHeight * ratio))
    if (width === this.canvas.width && height === this.canvas.height && ratio === this.ratio)
      return false
    this.canvas.width = width
    this.canvas.height = height
    this.width = cssWidth
    this.height = cssHeight
    this.ratio = ratio
    return true
  }

  /** Offscreen RGBA frames and the retained selection outline. */
  heldBytes() {
    let bytes = this.outline?.segments.buffer.byteLength ?? 0
    for (const layer of [this.frame, this.onion.before, this.onion.after])
      if (layer) bytes += layer.canvas.width * layer.canvas.height * 4
    return bytes
  }

  /** The current frame's pixels at 1:1, for previews. */
  get frameCanvas(): HTMLCanvasElement | null {
    return this.frame?.canvas ?? null
  }

  /** The composited color of one texel of the shown frame. */
  pixelAt(x: number, y: number): PackedColor | null {
    if (!this.sprite || !this.frameId) return null
    if (x < 0 || y < 0 || x >= this.sprite.width || y >= this.sprite.height) return null
    return compositeFrame(this.sprite, this.frameId, { rect: { x, y, width: 1, height: 1 } })[0]!
  }

  get viewport(): { width: number; height: number } {
    return { width: this.width, height: this.height }
  }

  /**
   * Show `frameId` of `sprite`. Pixels recomposite only where `dirty` says, or
   * everywhere when the sprite's size or the frame changed or `dirty` is
   * omitted.
   */
  setFrame(
    sprite: Sprite,
    frameId: string,
    dirty?: PixelRect | null,
    onion?: { before: string | null; after: string | null }
  ): void {
    const resized =
      !this.frame ||
      this.frame.canvas.width !== sprite.width ||
      this.frame.canvas.height !== sprite.height
    const full = resized || frameId !== this.frameId || dirty === undefined
    if (resized) this.frame = layer(sprite.width, sprite.height)
    this.sprite = sprite
    this.frameId = frameId
    const before = onion?.before ?? null
    const after = onion?.after ?? null
    const ghostsChanged = before !== this.before || after !== this.after
    this.before = before
    this.after = after
    if (!before) this.onion.before = null
    if (!after) this.onion.after = null
    const whole = { x: 0, y: 0, width: sprite.width, height: sprite.height }
    const area = full ? whole : dirty && clipRect(dirty, sprite.width, sprite.height)
    // Compare both neighbours against the *unfiltered* frame before tinting it.
    const shown = area ? compositeFrame(sprite, frameId, { rect: area }) : null
    const region = ghostsChanged ? whole : area
    if (region && (before || after)) {
      const current = region === area && shown ? shown : compositeFrame(sprite, frameId)
      if (before)
        this.onion.before = ghost(
          resized ? null : this.onion.before,
          sprite,
          before,
          current,
          region,
          'rgba(255,72,72,1)'
        )
      if (after)
        this.onion.after = ghost(
          resized ? null : this.onion.after,
          sprite,
          after,
          current,
          region,
          'rgba(72,140,255,1)'
        )
    }
    if (area && shown) paint(this.frame!, shown, area, this.filter)
  }

  /** Show composited pixels through `filter` (or as they are); repaints the shown frame. */
  setDisplayFilter(filter: DisplayFilter | null): void {
    if (filter === this.filter) return
    this.filter = filter
    if (this.frame && this.sprite && this.frameId)
      paint(
        this.frame,
        compositeFrame(this.sprite, this.frameId),
        { x: 0, y: 0, width: this.sprite.width, height: this.sprite.height },
        filter
      )
  }

  /** Largest zoom that fits the sprite with a margin, crisp on this display. */
  fit(margin = 48): Camera {
    const sprite = this.sprite
    if (!sprite || !this.width || !this.height) return this.camera
    const available = Math.min(
      (this.width - margin * 2) / sprite.width,
      (this.height - margin * 2) / sprite.height
    )
    const zoom = crispZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, available)), this.ratio, 'floor')
    return this.centered(zoom)
  }

  centered(zoom: number): Camera {
    const sprite = this.sprite
    if (!sprite) return this.camera
    return {
      zoom,
      x: Math.round(((this.width - sprite.width * zoom) / 2) * this.ratio) / this.ratio,
      y: Math.round(((this.height - sprite.height * zoom) / 2) * this.ratio) / this.ratio
    }
  }

  /** Zoom by `factor` keeping the texel under `screenX`,`screenY` in place. */
  zoomAt(screenX: number, screenY: number, zoom: number): Camera {
    const next = crispZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom)), this.ratio, 'round')
    const { x, y, zoom: current } = this.camera
    const texelX = (screenX - x) / current
    const texelY = (screenY - y) / current
    return {
      zoom: next,
      x: Math.round((screenX - texelX * next) * this.ratio) / this.ratio,
      y: Math.round((screenY - texelY * next) * this.ratio) / this.ratio
    }
  }

  /** Texel coordinates (fractional) under a point in CSS pixels relative to the canvas. */
  toTexel(screenX: number, screenY: number): PaintPoint {
    const { x, y, zoom } = this.camera
    return { x: (screenX - x) / zoom, y: (screenY - y) / zoom }
  }

  draw(overlays: RenderOverlays): void {
    const ctx = this.context
    const { ratio, theme } = this
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = theme.backdrop
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height)
    const sprite = this.sprite
    const frame = this.frame
    if (!sprite || !frame) return
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.imageSmoothingEnabled = false
    const { x, y, zoom } = this.camera
    const width = sprite.width * zoom
    const height = sprite.height * zoom
    const copies: [number, number][] = overlays.tileMode
      ? [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => [dx, dy] as [number, number]))
      : [[0, 0]]
    for (const [dx, dy] of copies) {
      const left = x + dx * width
      const top = y + dy * height
      this.checker(left, top, width, height)
      ctx.globalAlpha = dx === 0 && dy === 0 ? 1 : 0.55
      ctx.drawImage(frame.canvas, left, top, width, height)
      ctx.globalAlpha = 1
      // Ghosts go on top: most textures are opaque and would hide them underneath.
      if (dx === 0 && dy === 0) {
        ctx.globalAlpha = 0.4
        if (this.onion.before) ctx.drawImage(this.onion.before.canvas, left, top, width, height)
        if (this.onion.after) ctx.drawImage(this.onion.after.canvas, left, top, width, height)
        ctx.globalAlpha = 1
      }
    }
    if (overlays.grid && zoom * ratio >= 6) this.grid(sprite, zoom)
    if (overlays.uv?.length) this.faces(overlays.uv)
    ctx.strokeStyle = theme.border
    ctx.lineWidth = 1 / ratio
    ctx.strokeRect(x - 0.5 / ratio, y - 0.5 / ratio, width + 1 / ratio, height + 1 / ratio)
    this.axes(overlays, sprite)
    if (overlays.brush) this.brush(overlays.brush)
    if (overlays.selection) this.selection(overlays.selection)
    if (overlays.marquee) this.marquee(overlays.marquee)
    if (overlays.lasso?.length) this.path(overlays.lasso, true)
    if (overlays.gradient) this.path([overlays.gradient.from, overlays.gradient.to], false)
  }

  private checkerPattern(): CanvasPattern | null {
    const { checkerLight: light, checkerDark: dark } = this.theme
    const cached = this.checkerCache
    if (cached && cached.light === light && cached.dark === dark) return cached.pattern
    const cell = 8
    const tile = document.createElement('canvas')
    tile.width = tile.height = cell * 2
    const ctx = tile.getContext('2d')!
    ctx.fillStyle = light
    ctx.fillRect(0, 0, cell * 2, cell * 2)
    ctx.fillStyle = dark
    ctx.fillRect(0, 0, cell, cell)
    ctx.fillRect(cell, cell, cell, cell)
    const pattern = this.context.createPattern(tile, 'repeat')
    this.checkerCache = { light, dark, pattern }
    return pattern
  }

  private checker(left: number, top: number, width: number, height: number) {
    const ctx = this.context
    const pattern = this.checkerPattern()
    const startX = Math.max(left, 0)
    const startY = Math.max(top, 0)
    const endX = Math.min(left + width, this.width)
    const endY = Math.min(top + height, this.height)
    if (!pattern || endX <= startX || endY <= startY) return
    ctx.save()
    ctx.translate(left, top)
    // Scaled up on dense displays; smoothing would blur the cell edges.
    ctx.imageSmoothingEnabled = false
    ctx.fillStyle = pattern
    ctx.fillRect(startX - left, startY - top, endX - startX, endY - startY)
    ctx.restore()
  }

  private grid(sprite: Sprite, zoom: number) {
    const ctx = this.context
    const { x, y } = this.camera
    const ratio = this.ratio
    const firstColumn = Math.max(0, Math.floor(-x / zoom))
    const lastColumn = Math.min(sprite.width, Math.ceil((this.width - x) / zoom))
    const firstRow = Math.max(0, Math.floor(-y / zoom))
    const lastRow = Math.min(sprite.height, Math.ceil((this.height - y) / zoom))
    const top = Math.max(0, y)
    const bottom = Math.min(this.height, y + sprite.height * zoom)
    const left = Math.max(0, x)
    const right = Math.min(this.width, x + sprite.width * zoom)
    const align = (value: number) => (Math.round(value * ratio) + 0.5) / ratio
    ctx.lineWidth = 1 / ratio
    ctx.strokeStyle = this.theme.grid
    ctx.beginPath()
    for (let column = firstColumn; column <= lastColumn; column++) {
      const px = align(x + column * zoom)
      ctx.moveTo(px, top)
      ctx.lineTo(px, bottom)
    }
    for (let row = firstRow; row <= lastRow; row++) {
      const py = align(y + row * zoom)
      ctx.moveTo(left, py)
      ctx.lineTo(right, py)
    }
    ctx.stroke()
  }

  /** A dark line under the accent keeps outlines visible on any colour. */
  private faces(faces: readonly PixelRect[]) {
    const ctx = this.context
    const { x, y, zoom } = this.camera
    const { ratio } = this
    const align = (value: number) => (Math.round(value * ratio) + 0.5) / ratio
    ctx.save()
    ctx.beginPath()
    for (const face of faces) {
      const left = align(x + face.x * zoom)
      const top = align(y + face.y * zoom)
      ctx.rect(
        left,
        top,
        align(x + (face.x + face.width) * zoom) - left,
        align(y + (face.y + face.height) * zoom) - top
      )
    }
    ctx.lineWidth = 3 / ratio
    ctx.strokeStyle = 'rgba(0,0,0,0.45)'
    ctx.stroke()
    ctx.lineWidth = 1 / ratio
    ctx.strokeStyle = this.theme.accent
    ctx.stroke()
    ctx.restore()
  }

  private axes(overlays: RenderOverlays, sprite: Sprite) {
    if (!overlays.mirrorX && !overlays.mirrorY) return
    const ctx = this.context
    const { x, y, zoom } = this.camera
    ctx.save()
    ctx.strokeStyle = this.theme.accent
    ctx.globalAlpha = 0.8
    ctx.lineWidth = 1
    ctx.setLineDash([6, 4])
    ctx.beginPath()
    if (overlays.mirrorX) {
      const px = x + (sprite.width / 2) * zoom
      ctx.moveTo(px, y - 12)
      ctx.lineTo(px, y + sprite.height * zoom + 12)
    }
    if (overlays.mirrorY) {
      const py = y + (sprite.height / 2) * zoom
      ctx.moveTo(x - 12, py)
      ctx.lineTo(x + sprite.width * zoom + 12, py)
    }
    ctx.stroke()
    ctx.restore()
  }

  private brush(brush: NonNullable<RenderOverlays['brush']>) {
    const ctx = this.context
    const { x, y, zoom } = this.camera
    const color = brush.color
    const alpha = (color >>> 24) / 255
    ctx.save()
    ctx.fillStyle = brush.erase
      ? 'rgba(255,255,255,0.35)'
      : `rgba(${color & 0xff},${(color >>> 8) & 0xff},${(color >>> 16) & 0xff},${Math.max(0.25, alpha * 0.85)})`
    for (const point of brush.points)
      ctx.fillRect(x + point.x * zoom, y + point.y * zoom, zoom, zoom)
    // A light and a dark edge keep the footprint visible on any color.
    if (zoom >= 4) {
      ctx.lineWidth = 1
      for (const [style, inset] of [
        ['rgba(0,0,0,0.6)', 0.5],
        ['rgba(255,255,255,0.85)', 1.5]
      ] as const) {
        ctx.strokeStyle = style
        ctx.beginPath()
        for (const point of brush.points)
          ctx.rect(
            x + point.x * zoom + inset,
            y + point.y * zoom + inset,
            zoom - inset * 2,
            zoom - inset * 2
          )
        ctx.stroke()
      }
    }
    ctx.restore()
  }

  private selection(selection: Selection) {
    if (this.outline?.selection !== selection)
      this.outline = { selection, segments: selection.outline() }
    const { segments } = this.outline
    const ctx = this.context
    const { x, y, zoom } = this.camera
    ctx.save()
    ctx.beginPath()
    for (let index = 0; index < segments.length; index += 4) {
      ctx.moveTo(x + segments[index]! * zoom, y + segments[index + 1]! * zoom)
      ctx.lineTo(x + segments[index + 2]! * zoom, y + segments[index + 3]! * zoom)
    }
    ctx.lineWidth = 1
    ctx.strokeStyle = '#000'
    ctx.stroke()
    ctx.setLineDash([4, 4])
    ctx.lineDashOffset = -this.antsPhase
    ctx.strokeStyle = '#fff'
    ctx.stroke()
    ctx.restore()
  }

  /** A guide through texel centres: the lasso (closed) or the gradient direction. */
  private path(points: readonly PaintPoint[], closed: boolean) {
    const ctx = this.context
    const { x, y, zoom } = this.camera
    const at = (point: PaintPoint) =>
      [x + (point.x + 0.5) * zoom, y + (point.y + 0.5) * zoom] as const
    ctx.save()
    ctx.beginPath()
    points.forEach((point, index) => {
      const [px, py] = at(point)
      if (index === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    })
    if (closed) ctx.closePath()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = 'rgba(0,0,0,0.6)'
    ctx.stroke()
    ctx.setLineDash([4, 3])
    ctx.strokeStyle = this.theme.accent
    ctx.stroke()
    if (!closed)
      for (const point of points) {
        const [px, py] = at(point)
        ctx.setLineDash([])
        ctx.beginPath()
        ctx.arc(px, py, 4, 0, Math.PI * 2)
        ctx.fillStyle = '#fff'
        ctx.fill()
        ctx.stroke()
      }
    ctx.restore()
  }

  private marquee(rect: PixelRect) {
    const ctx = this.context
    const { x, y, zoom } = this.camera
    ctx.save()
    ctx.fillStyle = 'rgba(122,162,255,0.12)'
    ctx.fillRect(x + rect.x * zoom, y + rect.y * zoom, rect.width * zoom, rect.height * zoom)
    ctx.strokeStyle = this.theme.accent
    ctx.lineWidth = 1
    ctx.setLineDash([4, 3])
    ctx.strokeRect(
      x + rect.x * zoom + 0.5,
      y + rect.y * zoom + 0.5,
      rect.width * zoom - 1,
      rect.height * zoom - 1
    )
    ctx.restore()
  }
}

/** A zoom whose texels land on whole device pixels at 1:1 and above, so pixels stay square. */
function crispZoom(zoom: number, ratio: number, mode: 'round' | 'floor'): number {
  const device = zoom * ratio
  if (device < 1) return zoom
  return Math.max(1, mode === 'round' ? Math.round(device) : Math.floor(device)) / ratio
}

function layer(width: number, height: number): Layered {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is not available')
  return { canvas, context }
}

function paint(
  target: Layered,
  pixels: Uint32Array,
  rect: PixelRect,
  filter: DisplayFilter | null
) {
  const { x, y, width, height } = rect
  filter?.(pixels, rect)
  const bytes = new Uint8ClampedArray(
    pixels.buffer as ArrayBuffer,
    pixels.byteOffset,
    pixels.byteLength
  )
  target.context.putImageData(new ImageData(bytes, width, height), x, y)
}

/**
 * Another frame's pixels where they differ from the shown frame, tinted. On
 * opaque textures a whole-frame ghost would cover everything; the difference
 * is what an animator needs to see.
 */
function ghost(
  previous: Layered | null,
  sprite: Sprite,
  frameId: string,
  shown: Uint32Array,
  rect: PixelRect,
  color: string
): Layered {
  const target = previous ?? layer(sprite.width, sprite.height)
  const other = compositeFrame(sprite, frameId, { rect })
  for (let index = 0; index < other.length; index++)
    if (other[index] === shown[index]) other[index] = 0
  paint(target, other, rect, null)
  target.context.globalCompositeOperation = 'source-atop'
  target.context.globalAlpha = 0.6
  target.context.fillStyle = color
  target.context.fillRect(rect.x, rect.y, rect.width, rect.height)
  return target
}
