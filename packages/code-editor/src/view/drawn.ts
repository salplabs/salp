import type { TokenRuns } from '../language/tokens'
import { BOX_FIELDS } from './boxes'
import { writeText, type Painter } from './painter'
import { BLINKING, paintColor, paintShape } from './palette'
import type { Row } from './row'
import type { DrawnBoxes, Surface } from './surface'

/** Collects boxes for a surface. */
export class BoxList implements DrawnBoxes {
  private values = new Float64Array(64 * BOX_FIELDS)
  private readonly texts: (string | undefined)[] = []
  private count = 0

  start(): void {
    this.count = 0
  }

  place(
    paint: number,
    left: number,
    top: number,
    width: number,
    height: number,
    text?: string
  ): void {
    const at = this.count * BOX_FIELDS
    if (at === this.values.length) {
      const larger = new Float64Array(at * 2)
      larger.set(this.values)
      this.values = larger
    }
    const { values } = this
    this.texts[this.count++] = text
    values[at] = paint
    values[at + 1] = left
    values[at + 2] = top
    values[at + 3] = width
    values[at + 4] = height
  }

  finish(): void {}

  draw(surface: Surface, left: number, top: number, showsCarets = true): void {
    const { values, texts, count } = this
    for (let index = 0, at = 0; index < count; index++, at += BOX_FIELDS) {
      const paint = values[at]!
      const x = values[at + 1]! + left
      const y = values[at + 2]! + top
      const text = texts[index]
      if (text !== undefined) surface.text(text, x, y, paintColor(paint))
      else if (paintShape(paint) !== BLINKING)
        surface.box(paint, x, y, values[at + 3]!, values[at + 4]!)
      else if (showsCarets) surface.box(paintColor(paint), x, y, values[at + 3]!, values[at + 4]!)
    }
  }
}

/**
 * Keeps the tokens for a surface that draws them. The page only gets the text, for the IME. It
 * draws the few rows itself whose letters are joined.
 */
export class SurfacePainter implements Painter {
  readonly keepsNodes = true
  readonly inPage = false

  constructor(private readonly page: Painter) {}

  paint(row: Row, runs: TokenRuns, composing: boolean): void {
    // Another painter would replace the node that an IME edits.
    if (composing ? row.isPageDrawn : row.isJoined) {
      if (composing && !this.page.keepsNodes) return
      if (!row.isPageDrawn) this.setPageDrawn(row, true)
      this.page.paint(row, runs, composing)
      return
    }
    if (row.isPageDrawn) this.setPageDrawn(row, false)
    if (row.element.parentNode) row.nodes[0] = writeText(row, composing)
    // Marks are often set again as they were, which leaves the glyphs on the GPU as they are.
    if (row.painted.equals(runs)) return
    row.painted.copy(runs)
    row.prepared = 0
  }

  clear(row: Row): void {
    if (row.isPageDrawn) this.setPageDrawn(row, false)
    else empty(row)
  }

  private setPageDrawn(row: Row, isPageDrawn: boolean): void {
    if (row.isPageDrawn) this.page.clear(row)
    empty(row)
    row.isPageDrawn = isPageDrawn
    row.element.classList.toggle('salp-code-row-shown', isPageDrawn)
    row.element.style.clipPath = ''
  }
}

function empty(row: Row): void {
  row.painted.reset()
  row.nodes.length = 0
  row.element.textContent = ''
  row.prepared = 0
}
