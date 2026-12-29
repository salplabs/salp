import type { Boxes } from './boxes'
import type { Painter } from './painter'
import type { EditorView } from './editorView'
import type { Row } from './row'

export interface SurfaceMetrics {
  readonly faces: Uint8Array
  readonly styled: number
  readonly width: number
  readonly height: number
  readonly charWidth: number
  readonly lineHeight: number
  readonly tabSize: number
}

/** A layer of boxes that a surface draws. They were placed on the scrolled canvas. */
export interface DrawnBoxes extends Boxes {
  draw(canvas: Canvas, left: number, top: number, showsCarets?: boolean): void
}

/** Draws the visible part of the editor itself instead of leaving it to the DOM. */
export interface Surface {
  /** Independent target on the same renderer and device. */
  sibling?(): Surface
  /** Release text held by offscreen rows when switching documents. */
  open?(): void
  readonly element: HTMLElement
  /** Device pixels per CSS pixel that the surface was configured for. */
  readonly scale: number
  /** Prepares rows for the surface. Those that only the DOM can draw go to its painter. */
  createPainter(dom: Painter): Painter
  createBoxes(): DrawnBoxes
  /** Reads the font and colors of `host`. */
  configure(host: HTMLElement, metrics: SurfaceMetrics): void
  /** Takes over a new size of the metrics that it was configured with. */
  resize(): void
  draw(view: EditorView): void
  /** Whether the last frame lacks characters and has to be drawn again. */
  readonly incomplete: boolean
  /** Where an offset is in a row that is not measurable, from the start of the row. */
  xOf(row: Row, offset: number): number
  dispose(): void
}

/** What a frame is drawn on. All positions are CSS pixels from the top left corner of the editor. */
export interface Canvas {
  /**
   * Starts a frame. `left` is where the first column of the text is, which is cut off at
   * `visibleLeft`. Boxes that are drawn before the rows are below the text.
   */
  begin(left: number, visibleLeft: number): void
  box(paint: number, left: number, top: number, width: number, height: number): void
  /** Draws a row's text. Costs next to nothing if the row was not painted since the last frame. */
  row(row: Row, top: number): void
  /** What is drawn from here on is in the gutter, so nothing cuts it off. */
  gutter(): void
  /** Draws a number that ends at `right`. */
  number(value: number, right: number, top: number, color: number): void
  /** Draws a few characters outside of the rows, such as an icon. */
  text(text: string, left: number, top: number, color: number): void
  /** The color of the palette for any CSS color. */
  color(css: string): number
  end(): void
}
