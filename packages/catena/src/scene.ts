import { Visible } from './geometry'
import { type Graph, GRID_STEP, NONE, SELECTED } from './graph'

/** What is on the screen besides the graph. One object for the life of a view, changed in place. */
export class Scene {
  readonly visible = new Visible()
  /** Canvas position of the top left corner, and CSS pixels per unit. */
  x = 0
  y = 0
  scale = 1
  /** CSS pixels. */
  width = 0
  height = 0
  /** The camera is moving, so text may be scaled instead of drawn again. */
  isMoving = false

  hoveredNode = NONE
  hoveredPin = NONE
  hoveredWire = NONE
  selectedWire = NONE
  selectedRow = NONE

  /** The pin a new wire starts at, the pin it would connect to, and where its loose end is. */
  wirePin = NONE
  wireTarget = NONE
  wireX = 0
  wireY = 0
  /** Bits of the pin types the new wire may end at. */
  legalTypes = 0
  /** The wire that is being moved, which the new one is drawn instead of. */
  movedWire = NONE

  /** A selection rectangle on the canvas, empty when `right` is not larger than `left`. */
  left = 0
  top = 0
  right = 0
  bottom = 0

  constructor(readonly graph: Graph) {}

  /** Whether a wire stands out: it or one of its ends is selected or below the pointer. */
  isActive(wire: number): boolean {
    const { graph, hoveredPin, hoveredNode } = this
    const from = graph.wireFrom(wire)
    const to = graph.wireTo(wire)
    if (wire === this.hoveredWire || wire === this.selectedWire) return true
    if (from === hoveredPin || to === hoveredPin) return true
    const start = graph.visibleNode(graph.nodeOfRow(from >> 1))
    const end = graph.visibleNode(graph.nodeOfRow(to >> 1))
    if (graph.hasFlag(start, SELECTED) || graph.hasFlag(end, SELECTED)) return true
    // The whole wires of a busy pin come back as soon as the pointer is at one of the nodes.
    return (
      hoveredNode !== NONE && graph.isBusy(wire) && (start === hoveredNode || end === hoveredNode)
    )
  }
}

/** Device pixels between the dots of the background, shared by both renderers. */
export function gridStep(scale: number, density: number): number {
  let step = GRID_STEP * scale
  while (step > 0 && step < 10) step *= 2
  return step * density
}

/** Colors that kinds, pin types and wires refer to with a number. */
export interface Theme {
  /** One color per node kind. */
  readonly kinds: readonly string[]
  /** One color per pin type. */
  readonly pins: readonly string[]
  /** One color per wire style. */
  readonly wires: readonly string[]
  /** Styles whose wires are dashed, so that nobody has to tell colors apart. */
  readonly dashed: readonly boolean[]
  readonly font: string
  readonly card: string
  readonly header: string
  readonly border: string
  readonly text: string
  readonly muted: string
  readonly accent: string
  readonly warning: string
  readonly grid: string
}

/**
 * Colors by number, for both renderers: per kind, those of all cards, per pin type and wire style.
 * The canvas paints the parts of a card in this order.
 */
export const BORDER = 16
export const ALARM = 17
export const ACCENT = 18
export const CARD = 19
export const HEAD = 20
export const TEXT = 21
export const MUTED = 22
export const GRID = 23
export const PINS = 24
export const WIRES = 56
export const COLORS = 72

export function colorsOf(theme: Theme): string[] {
  const { kinds, border, warning, accent, card, header, text, muted, grid, pins, wires } = theme
  const fill = (some: readonly string[], length: number, otherwise = '#0000') =>
    Array.from({ length }, (_, at) => some[at] ?? otherwise)
  return [
    // A kind without a color is not invisible.
    ...fill(kinds, BORDER, border),
    border,
    warning,
    accent,
    card,
    header,
    text,
    muted,
    grid,
    ...fill(pins, WIRES - PINS),
    ...fill(wires, COLORS - WIRES)
  ]
}

export const FONT_SIZE = 12
export const TEXT_INSET = 14
/** How much of a row what is at its right can have. */
export const MOST_DETAIL = 0.55
/** Below these scales, rows and then all texts but those of frames are too small to read. */
export const ROWS_SCALE = 0.42
export const HEADERS_SCALE = 0.22

/** Draws a scene. The view does not know which kind it uses. */
export interface Surface {
  readonly element: HTMLElement
  setTheme(theme: Theme): void
  /** A font finished loading. */
  readFont?(): void
  /** CSS pixels and device pixels per CSS pixel. */
  resize(width: number, height: number, density: number): void
  /**
   * `isRepeat` if nothing changed since the last frame. Returns whether it needs another one, for
   * example because glyphs are missing.
   */
  draw(scene: Scene, isRepeat: boolean): boolean
  dispose(): void
}
