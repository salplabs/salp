import type { PixelRect } from '../pixelRegion'
import {
  brushFootprint,
  constrainShapeEnd,
  ditherAllows,
  PixelPerfectStroke,
  rasterizeShape,
  type BrushShape,
  type PaintPoint,
  type PaintShape
} from '../texturePaint'
import { compositeFrame } from '../sprite/composite'
import { blendPixel, TRANSPARENT, type PackedColor } from '../sprite/packedColor'
import { getCel } from '../sprite/sprite'
import type { Gesture, SpriteChange, SpriteDocument } from '../sprite/spriteDocument'
import type { PixelEdit } from '../sprite/tiledImage'
import { matchColorRegion } from './fill'
import { combineSelection, Selection, type SelectionMode } from './selection'

export type ToolId =
  | 'pencil'
  | 'eraser'
  | 'bucket'
  | 'pick'
  | 'line'
  | 'rectangle'
  | 'ellipse'
  | 'marquee'
  | 'lasso'
  | 'wand'
  | 'move'
  | 'gradient'

/** How a painting tool combines its color with the pixel under it. */
export type InkId = 'simple' | 'lockAlpha' | 'shading'

export type ToolSettings = {
  size: number
  shape: BrushShape
  /** 1px freehand strokes drop L-shaped corners. */
  pixelPerfect: boolean
  ink: InkId
  /** Mirror across the vertical centre line. */
  mirrorX: boolean
  /** Mirror across the horizontal centre line. */
  mirrorY: boolean
  dither: boolean
  filled: boolean
  contiguous: boolean
  tolerance: number
}

export const DEFAULT_TOOL_SETTINGS: ToolSettings = {
  size: 1,
  shape: 'square',
  pixelPerfect: true,
  ink: 'simple',
  mirrorX: false,
  mirrorY: false,
  dither: false,
  filled: false,
  contiguous: true,
  tolerance: 0
}

export type ToolButton = 'primary' | 'secondary'

export type ToolPointer = {
  /** Texel coordinates; fractional while between texels. */
  x: number
  y: number
  button: ToolButton
  shift: boolean
  alt: boolean
}

/** What the tool session needs from the studio around it. */
export type ToolHost = {
  readonly document: SpriteDocument
  layerId(): string
  frameId(): string
  settings(): ToolSettings
  color(button: ToolButton): PackedColor
  palette(): readonly PackedColor[]
  selection(): Selection | null
  setSelection(selection: Selection | null): void
  picked(color: PackedColor, button: ToolButton): void
  /**
   * Last say on every pixel the simple ink paints: `blended` is the
   * source-over result, `color` the brush color. A colorable TGA layer, for
   * example, writes the brush color as is.
   */
  painted?(blended: PackedColor, color: PackedColor): PackedColor
}

const PAINT_TOOLS: readonly ToolId[] = [
  'pencil',
  'eraser',
  'bucket',
  'line',
  'rectangle',
  'ellipse'
]

type Drag =
  | {
      kind: 'stroke'
      gesture: Gesture
      edit: PixelEdit
      last: PaintPoint
      perfect: PixelPerfectStroke | null
    }
  | {
      kind: 'shape'
      gesture: Gesture
      edit: PixelEdit
      shape: PaintShape
      from: PaintPoint
      painted: PaintPoint[]
    }
  /** A fill paints on press; the open gesture commits on release like every paint tool. */
  | { kind: 'fill'; gesture: Gesture; edit: PixelEdit }
  | { kind: 'marquee'; from: PaintPoint; to: PaintPoint; mode: SelectionMode }
  | { kind: 'lasso'; points: PaintPoint[]; mode: SelectionMode }
  | {
      kind: 'gradient'
      gesture: Gesture
      edit: PixelEdit
      from: PaintPoint
      area: PixelRect
    }
  | {
      kind: 'move'
      gesture: Gesture
      edit: PixelEdit
      from: PaintPoint
      offset: PaintPoint
      source: Selection
      pixels: Uint32Array
      selected: Selection | null
    }

/**
 * Turns pointer input into document gestures. One press to release is one
 * gesture, so one undo step. Painting is computed from each pixel's color
 * before the gesture, which keeps translucent strokes from building up and
 * makes every ink idempotent.
 */
export class ToolSession {
  private drag: Drag | null = null
  private pressed: ToolButton = 'primary'
  private lastStrokeEnd: PaintPoint | null = null
  private dirtyRect: PixelRect | null = null
  /** The marquee rectangle while dragging, for the overlay. */
  marqueePreview: PixelRect | null = null
  /** The lasso outline while dragging, in texel coordinates. */
  lassoPreview: readonly PaintPoint[] | null = null
  /** The gradient's start and end while dragging. */
  gradientPreview: { from: PaintPoint; to: PaintPoint } | null = null

  constructor(private readonly host: ToolHost) {}

  get active(): boolean {
    return this.drag !== null
  }

  /** The button holding the press in progress, or `null` without one. */
  get button(): ToolButton | null {
    return this.drag ? this.pressed : null
  }

  /** Pixels changed since the last call, for the renderer. */
  takeDirty(): PixelRect | null {
    const rect = this.dirtyRect
    this.dirtyRect = null
    return rect
  }

  /** Start a press. Returns whether a gesture began. */
  down(tool: ToolId, pointer: ToolPointer): boolean {
    this.cancel()
    this.pressed = pointer.button
    const point = texel(pointer)
    if (tool === 'pick' || (pointer.alt && PAINT_TOOLS.includes(tool))) {
      this.pick(point, pointer.button)
      return false
    }
    if (tool === 'marquee') {
      this.drag = { kind: 'marquee', from: point, to: point, mode: selectionMode(pointer) }
      this.marqueePreview = rectBetween(point, point)
      return true
    }
    if (tool === 'lasso') {
      this.drag = { kind: 'lasso', points: [point], mode: selectionMode(pointer) }
      this.lassoPreview = [point]
      return true
    }
    if (tool === 'wand') {
      this.wand(point, selectionMode(pointer))
      return false
    }
    const gesture = this.host.document.begin(labelOf(tool))
    const edit = gesture.pixels(this.host.layerId(), this.host.frameId())
    if (!edit) {
      gesture.cancel()
      return false
    }
    if (tool === 'gradient') {
      const sprite = this.host.document.sprite
      const area = this.host.selection()?.bounds ?? {
        x: 0,
        y: 0,
        width: sprite.width,
        height: sprite.height
      }
      this.drag = { kind: 'gradient', gesture, edit, from: point, area }
      this.gradientPreview = { from: point, to: point }
      this.gradientTo(point, pointer.button)
      return true
    }
    if (tool === 'bucket') {
      this.drag = { kind: 'fill', gesture, edit }
      this.fill(edit, point, pointer.button)
      return true
    }
    if (tool === 'move') {
      const sprite = this.host.document.sprite
      const source = this.host.selection() ?? Selection.all(sprite.width, sprite.height)
      const { bounds } = source
      const pixels = new Uint32Array(bounds.width * bounds.height)
      for (let y = 0; y < bounds.height; y++)
        for (let x = 0; x < bounds.width; x++)
          if (source.contains(bounds.x + x, bounds.y + y))
            pixels[y * bounds.width + x] = edit.get(bounds.x + x, bounds.y + y)
      this.drag = {
        kind: 'move',
        gesture,
        edit,
        from: point,
        offset: { x: 0, y: 0 },
        source,
        pixels,
        selected: this.host.selection()
      }
      return true
    }
    if (tool === 'line' || tool === 'rectangle' || tool === 'ellipse') {
      this.drag = { kind: 'shape', gesture, edit, shape: tool, from: point, painted: [] }
      this.reshape(point, pointer)
      return true
    }
    // Pencil and eraser. Shift draws a line from where the last stroke ended.
    const settings = this.host.settings()
    const perfect = settings.pixelPerfect && settings.size === 1 ? new PixelPerfectStroke() : null
    const start = pointer.shift && this.lastStrokeEnd ? this.lastStrokeEnd : point
    this.drag = { kind: 'stroke', gesture, edit, last: start, perfect }
    this.strokeTo(point, tool === 'eraser', pointer.button)
    return true
  }

  move(tool: ToolId, pointer: ToolPointer): void {
    const drag = this.drag
    if (!drag) return
    const point = texel(pointer)
    switch (drag.kind) {
      case 'stroke':
        this.strokeTo(point, tool === 'eraser', pointer.button)
        return
      case 'shape':
        this.reshape(point, pointer)
        return
      case 'marquee':
        drag.to = point
        this.marqueePreview = rectBetween(drag.from, point)
        return
      case 'move':
        this.moveTo({ x: point.x - drag.from.x, y: point.y - drag.from.y })
        return
      case 'lasso': {
        const last = drag.points.at(-1)!
        if (last.x !== point.x || last.y !== point.y) drag.points.push(point)
        this.lassoPreview = drag.points
        return
      }
      case 'gradient':
        this.gradientPreview = { from: drag.from, to: point }
        this.gradientTo(point, pointer.button)
    }
  }

  /** End the press; returns the committed change, if anything changed. */
  up(): SpriteChange | null {
    const drag = this.drag
    this.drag = null
    if (!drag) return null
    if (drag.kind === 'marquee') {
      this.marqueePreview = null
      const sprite = this.host.document.sprite
      const rect = rectBetween(drag.from, drag.to)
      // A click without a drag clears the selection, as in every paint program.
      const clicked = rect.width === 1 && rect.height === 1 && drag.mode === 'replace'
      const next = clicked ? null : Selection.rect(sprite.width, sprite.height, rect)
      this.host.setSelection(
        clicked ? null : combineSelection(this.host.selection(), next, drag.mode)
      )
      return null
    }
    if (drag.kind === 'lasso') {
      this.lassoPreview = null
      const sprite = this.host.document.sprite
      const next =
        drag.points.length < 3
          ? null
          : Selection.fromMask(
              sprite.width,
              sprite.height,
              polygonMask(drag.points, sprite.width, sprite.height)
            )
      this.host.setSelection(
        !next && drag.mode === 'replace'
          ? null
          : combineSelection(this.host.selection(), next, drag.mode)
      )
      return null
    }
    if (drag.kind === 'gradient') this.gradientPreview = null
    if (drag.kind === 'stroke') this.lastStrokeEnd = drag.last
    if (drag.kind === 'move') {
      const moved = drag.selected?.translate(drag.offset.x, drag.offset.y) ?? null
      if (drag.selected) this.host.setSelection(moved)
    }
    return this.finish(drag.gesture)
  }

  cancel(): void {
    const drag = this.drag
    this.drag = null
    this.marqueePreview = null
    this.lassoPreview = null
    this.gradientPreview = null
    if (!drag || drag.kind === 'marquee' || drag.kind === 'lasso') return
    this.mark(drag.edit.dirty)
    drag.gesture.cancel()
  }

  /** Brush pixels a press at `point` would paint, for the cursor preview. */
  footprint(point: PaintPoint): PaintPoint[] {
    const settings = this.host.settings()
    const center = texel(point)
    const points: PaintPoint[] = []
    for (const mirrored of this.mirrors(center))
      for (const offset of brushFootprint(settings.size, settings.shape))
        points.push({ x: mirrored.x + offset.x, y: mirrored.y + offset.y })
    return points
  }

  private finish(gesture: Gesture): SpriteChange | null {
    const change = gesture.commit()
    for (const region of change?.pixels ?? []) this.mark(region.bounds)
    return change
  }

  private pick(point: PaintPoint, button: ToolButton) {
    const sprite = this.host.document.sprite
    if (point.x < 0 || point.y < 0 || point.x >= sprite.width || point.y >= sprite.height) return
    const [color] = compositeFrame(sprite, this.host.frameId(), {
      rect: { x: point.x, y: point.y, width: 1, height: 1 }
    })
    this.host.picked(color ?? TRANSPARENT, button)
  }

  private wand(point: PaintPoint, mode: SelectionMode) {
    const sprite = this.host.document.sprite
    const settings = this.host.settings()
    const image = getCel(sprite, this.host.layerId(), this.host.frameId())?.image
    const read = (x: number, y: number) => image?.get(x, y) ?? TRANSPARENT
    const mask = matchColorRegion(
      sprite.width,
      sprite.height,
      read,
      point.x,
      point.y,
      settings.tolerance,
      settings.contiguous
    )
    if (!mask) {
      if (mode === 'replace') this.host.setSelection(null)
      return
    }
    const next = Selection.fromMask(sprite.width, sprite.height, mask)
    this.host.setSelection(combineSelection(this.host.selection(), next, mode))
  }

  private fill(edit: PixelEdit, point: PaintPoint, button: ToolButton) {
    const settings = this.host.settings()
    const selection = this.host.selection()
    if (selection && !selection.contains(point.x, point.y)) return
    const mask = matchColorRegion(
      edit.width,
      edit.height,
      (x, y) => edit.get(x, y),
      point.x,
      point.y,
      settings.tolerance,
      settings.contiguous,
      selection?.mask
    )
    if (!mask) return
    const color = this.host.color(button)
    for (let y = 0; y < edit.height; y++)
      for (let x = 0; x < edit.width; x++)
        if (mask[y * edit.width + x])
          this.plot(edit, x, y, color, false, button, settings, selection)
  }

  private strokeTo(point: PaintPoint, erase: boolean, button: ToolButton) {
    const drag = this.drag
    if (drag?.kind !== 'stroke') return
    const settings = this.host.settings()
    const selection = this.host.selection()
    const footprint = brushFootprint(settings.size, settings.shape)
    const color = this.host.color(button)
    for (const step of rasterizeShape('line', drag.last, point, Infinity, Infinity)) {
      if (drag.perfect) {
        const corner = drag.perfect.push(step)
        this.stamp(drag.edit, step, color, erase, button, settings, selection, footprint)
        if (corner)
          for (const mirrored of this.mirrors(corner))
            // A mirror of another stroke texel may land here; keep what it painted.
            if (!this.mirrors(mirrored).some(point => drag.perfect!.covers(point)))
              this.restore(drag.edit, mirrored)
      } else this.stamp(drag.edit, step, color, erase, button, settings, selection, footprint)
    }
    drag.last = point
  }

  private reshape(point: PaintPoint, pointer: ToolPointer) {
    const drag = this.drag
    if (drag?.kind !== 'shape') return
    for (const painted of drag.painted) this.restore(drag.edit, painted)
    const end = pointer.shift ? constrainShapeEnd(drag.shape, drag.from, point) : point
    const settings = this.host.settings()
    const selection = this.host.selection()
    const footprint = brushFootprint(settings.size, settings.shape)
    const color = this.host.color(pointer.button)
    const points = rasterizeShape(drag.shape, drag.from, end, Infinity, Infinity, {
      filled: settings.filled
    })
    const painted: PaintPoint[] = []
    for (const step of points)
      this.stamp(
        drag.edit,
        step,
        color,
        false,
        pointer.button,
        settings,
        selection,
        footprint,
        painted
      )
    drag.painted = painted
  }

  private moveTo(offset: PaintPoint) {
    const drag = this.drag
    if (drag?.kind !== 'move') return
    if (offset.x === drag.offset.x && offset.y === drag.offset.y) return
    const { edit, source, pixels } = drag
    const { bounds } = source
    const previous = { ...bounds, x: bounds.x + drag.offset.x, y: bounds.y + drag.offset.y }
    // Put back what the last position covered, lift the source, then drop the pixels.
    for (const rect of [previous, bounds])
      for (let y = rect.y; y < rect.y + rect.height; y++)
        for (let x = rect.x; x < rect.x + rect.width; x++) edit.restore(x, y)
    for (let y = bounds.y; y < bounds.y + bounds.height; y++)
      for (let x = bounds.x; x < bounds.x + bounds.width; x++)
        if (source.contains(x, y)) edit.set(x, y, TRANSPARENT)
    for (let y = 0; y < bounds.height; y++)
      for (let x = 0; x < bounds.width; x++) {
        const pixel = pixels[y * bounds.width + x]!
        if (pixel >>> 24 === 0) continue
        edit.set(bounds.x + offset.x + x, bounds.y + offset.y + y, pixel)
      }
    drag.offset = offset
    this.mark(previous)
    this.mark(bounds)
    this.mark({ ...bounds, x: bounds.x + offset.x, y: bounds.y + offset.y })
  }

  /**
   * Fill the selection (or the layer) from the primary color at the press to
   * the secondary at `to`; with dither on, an ordered 4×4 pattern mixes the two
   * colors instead of blending them, as pixel art usually wants.
   */
  private gradientTo(to: PaintPoint, button: ToolButton) {
    const drag = this.drag
    if (drag?.kind !== 'gradient') return
    const { edit, from, area } = drag
    const settings = this.host.settings()
    const inkSettings = settings.ink === 'shading' ? DEFAULT_TOOL_SETTINGS : settings
    const selection = this.host.selection()
    const start = this.host.color(button)
    const end = this.host.color(button === 'primary' ? 'secondary' : 'primary')
    const dx = to.x - from.x
    const dy = to.y - from.y
    const length = dx * dx + dy * dy
    for (let y = area.y; y < area.y + area.height; y++)
      for (let x = area.x; x < area.x + area.width; x++) {
        if (selection && !selection.contains(x, y)) continue
        const t =
          length === 0
            ? 0
            : Math.max(0, Math.min(1, ((x - from.x) * dx + (y - from.y) * dy) / length))
        const color = settings.dither
          ? t > BAYER_4[(y & 3) * 4 + (x & 3)]!
            ? end
            : start
          : mixColors(start, end, t)
        const next = this.ink(inkSettings, edit.original(x, y), color, button)
        if (next === null) edit.restore(x, y)
        else edit.set(x, y, next)
      }
    this.mark(area)
  }

  /** Paint the brush at `center` (and its mirrors), optionally recording covered pixels. */
  private stamp(
    edit: PixelEdit,
    center: PaintPoint,
    color: PackedColor,
    erase: boolean,
    button: ToolButton,
    settings: ToolSettings = this.host.settings(),
    selection: Selection | null = this.host.selection(),
    footprint: readonly PaintPoint[] = brushFootprint(settings.size, settings.shape),
    covered?: PaintPoint[]
  ): void {
    const mirrors = this.mirrors(center, settings)
    for (let m = 0; m < mirrors.length; m++) {
      const mirrored = mirrors[m]!
      const mx = mirrored.x
      const my = mirrored.y
      for (let f = 0; f < footprint.length; f++) {
        const offset = footprint[f]!
        const x = mx + offset.x
        const y = my + offset.y
        if (this.plot(edit, x, y, color, erase, button, settings, selection) && covered) {
          covered.push({ x, y })
        }
      }
    }
  }

  /** Apply the ink to one pixel; returns whether the pixel may have changed. */
  private plot(
    edit: PixelEdit,
    x: number,
    y: number,
    color: PackedColor,
    erase: boolean,
    button: ToolButton,
    settings: ToolSettings = this.host.settings(),
    selection: Selection | null = this.host.selection()
  ): boolean {
    if (x < 0 || y < 0 || x >= edit.width || y >= edit.height) return false
    if (settings.dither && !ditherAllows(x, y)) return false
    if (selection && !selection.contains(x, y)) return false
    const original = edit.original(x, y)
    const next = erase ? TRANSPARENT : this.ink(settings, original, color, button)
    if (next === null) return false
    if (edit.set(x, y, next)) this.markPixel(x, y)
    return true
  }

  private ink(
    settings: ToolSettings,
    original: PackedColor,
    color: PackedColor,
    button: ToolButton
  ): PackedColor | null {
    const next = this.mix(settings, original, color, button)
    // Lock alpha keeps the pixel's alpha and shading steps to exact palette
    // colors; only the blending ink hands its result to the host.
    if (next === null || settings.ink !== 'simple' || !this.host.painted) return next
    return this.host.painted(next, color)
  }

  private mix(
    settings: ToolSettings,
    original: PackedColor,
    color: PackedColor,
    button: ToolButton
  ): PackedColor | null {
    switch (settings.ink) {
      case 'lockAlpha': {
        const alpha = original >>> 24
        if (alpha === 0) return null
        const painted = blendPixel(original | 0xff000000, color)
        return ((alpha << 24) | (painted & 0xffffff)) >>> 0
      }
      case 'shading': {
        // Step along the palette: primary lightens to the next swatch, secondary darkens.
        const palette = this.host.palette()
        const index = palette.indexOf(original)
        if (index < 0) return null
        const next = palette[index + (button === 'primary' ? 1 : -1)]
        return next ?? null
      }
      default:
        return blendPixel(original, color)
    }
  }

  private restore(edit: PixelEdit, point: PaintPoint) {
    if (edit.restore(point.x, point.y)) this.markPixel(point.x, point.y)
  }

  private mirrors(point: PaintPoint, settings: ToolSettings = this.host.settings()): PaintPoint[] {
    const sprite = this.host.document.sprite
    const points = [point]
    if (settings.mirrorX) points.push({ x: sprite.width - 1 - point.x, y: point.y })
    if (settings.mirrorY) {
      const baseCount = points.length
      for (let i = 0; i < baseCount; i++) {
        const p = points[i]!
        points.push({ x: p.x, y: sprite.height - 1 - p.y })
      }
    }
    return points
  }

  private markPixel(x: number, y: number) {
    const current = this.dirtyRect
    if (!current) {
      this.dirtyRect = { x, y, width: 1, height: 1 }
      return
    }
    const right = current.x + current.width
    const bottom = current.y + current.height
    if (x < current.x) {
      current.width = right - x
      current.x = x
    } else if (x >= right) {
      current.width = x - current.x + 1
    }
    if (y < current.y) {
      current.height = bottom - y
      current.y = y
    } else if (y >= bottom) {
      current.height = y - current.y + 1
    }
  }

  private mark(rect: PixelRect | null) {
    if (!rect) return
    const current = this.dirtyRect
    if (!current) {
      this.dirtyRect = { ...rect }
      return
    }
    const x = Math.min(current.x, rect.x)
    const y = Math.min(current.y, rect.y)
    this.dirtyRect = {
      x,
      y,
      width: Math.max(current.x + current.width, rect.x + rect.width) - x,
      height: Math.max(current.y + current.height, rect.y + rect.height) - y
    }
  }
}

function texel(point: PaintPoint): PaintPoint {
  return { x: Math.floor(point.x), y: Math.floor(point.y) }
}

function rectBetween(a: PaintPoint, b: PaintPoint): PixelRect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, width: Math.abs(a.x - b.x) + 1, height: Math.abs(a.y - b.y) + 1 }
}

function selectionMode(pointer: ToolPointer): SelectionMode {
  return pointer.alt ? 'subtract' : pointer.shift ? 'add' : 'replace'
}

function labelOf(tool: ToolId): string {
  switch (tool) {
    case 'pencil':
      return 'Pencil'
    case 'eraser':
      return 'Eraser'
    case 'bucket':
      return 'Fill'
    case 'line':
      return 'Line'
    case 'rectangle':
      return 'Rectangle'
    case 'ellipse':
      return 'Ellipse'
    case 'move':
      return 'Move'
    case 'gradient':
      return 'Gradient'
    default:
      return tool
  }
}

/** Ordered-dither thresholds for a 4×4 Bayer matrix, in (0, 1). */
const BAYER_4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(
  value => (value + 0.5) / 16
)

/** Straight-alpha linear mix of two packed colors. */
function mixColors(a: PackedColor, b: PackedColor, t: number): PackedColor {
  let out = 0
  for (let shift = 0; shift < 32; shift += 8) {
    const value = Math.round(((a >>> shift) & 0xff) * (1 - t) + ((b >>> shift) & 0xff) * t)
    out |= value << shift
  }
  return out >>> 0
}

/** Pixels whose centres fall inside the polygon (even-odd rule). */
function polygonMask(points: readonly PaintPoint[], width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height)
  // Vertices sit on texel centres, so the outline's own pixels count as inside.
  const xs = points.map(point => point.x + 0.5)
  const ys = points.map(point => point.y + 0.5)
  const top = Math.max(0, Math.floor(Math.min(...ys)))
  const bottom = Math.min(height - 1, Math.ceil(Math.max(...ys)))
  for (let y = top; y <= bottom; y++) {
    const cy = y + 0.5
    const crossings: number[] = []
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const yi = ys[i]!
      const yj = ys[j]!
      if (yi > cy === yj > cy) continue
      crossings.push(xs[i]! + ((cy - yi) * (xs[j]! - xs[i]!)) / (yj - yi))
    }
    crossings.sort((a, b) => a - b)
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const left = Math.max(0, Math.ceil(crossings[k]! - 0.5))
      const right = Math.min(width - 1, Math.floor(crossings[k + 1]! - 0.5))
      if (right >= left) mask.fill(1, y * width + left, y * width + right + 1)
    }
  }
  // The outline itself belongs to the selection too.
  for (let index = 0; index < points.length; index++) {
    const a = points[index]!
    const b = points[(index + 1) % points.length]!
    for (const point of rasterizeShape('line', a, b, width, height))
      mask[point.y * width + point.x] = 1
  }
  return mask
}
