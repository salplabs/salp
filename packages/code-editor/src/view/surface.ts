import type { Row } from './row'

export interface SurfaceMetrics {
  readonly width: number
  readonly height: number
  readonly charWidth: number
  readonly lineHeight: number
  readonly tabSize: number
}

/**
 * Draws the visible part of the editor itself instead of leaving it to the page. All positions are
 * CSS pixels from the top left corner of the editor.
 */
export interface Surface {
  readonly element: HTMLElement
  /** Device pixels per CSS pixel that the surface was configured for. */
  readonly scale: number
  /** Reads the font and colors of `host`. */
  configure(host: HTMLElement, metrics: SurfaceMetrics): void
  /**
   * Starts a frame. `left` is where the first column of the text is. Boxes that are drawn before
   * the rows are below the text.
   */
  begin(left: number): void
  box(paint: number, left: number, top: number, width: number, height: number): void
  /** Draws a row's text. Costs next to nothing if the row was not painted since the last frame. */
  row(row: Row, top: number): void
  /** Draws a number that ends at `right`. */
  number(value: number, right: number, top: number, color: number): void
  /** Draws a few characters outside of the rows, such as an icon. */
  text(text: string, left: number, top: number, color: number): void
  /** The color of the palette for any CSS color. */
  color(css: string): number
  end(): void
  /** Whether the last frame lacks characters and has to be drawn again. */
  readonly incomplete: boolean
  /** Where an offset is in a row that is not measurable, from the start of the row. */
  xOf(row: Row, offset: number): number
  dispose(): void
}
