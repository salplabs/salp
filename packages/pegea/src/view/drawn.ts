import { PLAIN, type TokenRuns } from '../language/tokens'
import { mainRange } from '../model/selection'
import { BOX_FIELDS, FOLD_WIDTH } from './boxes'
import type { EditorView } from './editorView'
import type { Painter } from './painter'
import { BLINKING, GUTTER_TEXT, paintColor, paintShape } from './palette'
import type { Row } from './row'
import type { Canvas, DrawnBoxes } from './surface'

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

  draw(canvas: Canvas, left: number, top: number, showsCarets = true): void {
    const { values, texts, count } = this
    for (let index = 0, at = 0; index < count; index++, at += BOX_FIELDS) {
      const paint = values[at]!
      const x = values[at + 1]! + left
      const y = values[at + 2]! + top
      const text = texts[index]
      if (text !== undefined) canvas.text(text, x, y, paintColor(paint))
      else if (paintShape(paint) !== BLINKING)
        canvas.box(paint, x, y, values[at + 3]!, values[at + 4]!)
      else if (showsCarets) canvas.box(paintColor(paint), x, y, values[at + 3]!, values[at + 4]!)
    }
  }
}

/** Draws all that a view with a surface shows. */
export function drawFrame(canvas: Canvas, view: EditorView): void {
  const { gutterWidth, vertical, horizontal, plan, options, model } = view
  const { all } = view.rows
  // Boxes are placed on the scrolled canvas.
  const top = vertical.base - vertical.offset
  const left = gutterWidth + horizontal.base - horizontal.offset
  canvas.begin(gutterWidth - horizontal.offset, gutterWidth)
  ;(view.under as DrawnBoxes).draw(canvas, left, top)
  for (let index = plan.firstVisible; index <= plan.lastVisible; index++)
    if (all[index]!.labels.length && !all[index]!.isPageDrawn)
      drawSwatches(canvas, view, all[index]!, left, plan.tops[index]! - vertical.offset)
  for (let index = plan.firstVisible; index <= plan.lastVisible; index++)
    if (!all[index]!.isPageDrawn) canvas.row(all[index]!, plan.tops[index]! - vertical.offset)
  ;(view.over as DrawnBoxes).draw(canvas, left, top)
  ;(view.carets as DrawnBoxes).draw(canvas, left, top, view.showsCaret)
  canvas.gutter()
  if (options.lineNumbers !== false) {
    const active = model.text.lineAt(mainRange(model.selection).head)
    for (let index = plan.firstVisible; index <= plan.lastVisible; index++) {
      const row = all[index]!
      if (row.segment) continue
      const color = row.line === active ? PLAIN : GUTTER_TEXT
      const numberTop = plan.tops[index]! - vertical.offset
      canvas.number(row.line + 1, gutterWidth - FOLD_WIDTH, numberTop, color)
    }
  }
  ;(view.icons as DrawnBoxes).draw(canvas, 0, top)
  canvas.end()
}

function drawSwatches(canvas: Canvas, view: EditorView, row: Row, left: number, top: number): void {
  const size = Math.round(view.charWidth * 1.4)
  const y = top + Math.round((view.lineHeight - size) / 2)
  for (let index = 0; index < row.labels.length; index++) {
    const { swatch } = row.labels[index]!
    if (!swatch) continue
    const x = view.xOf(row, row.labelOffsets[index]!) + left
    canvas.box(canvas.color(swatch), x + 1, y, size, size)
  }
}

/** Keeps the tokens for a surface that draws them. The page draws the few rows with joined letters. */
export class SurfacePainter implements Painter {
  readonly inPage = false

  constructor(private readonly page: Painter) {}

  paint(row: Row, runs: TokenRuns): void {
    if (row.isJoined !== row.isPageDrawn) this.setPageDrawn(row, row.isJoined)
    if (row.isJoined) return this.page.paint(row, runs)
    // Marks are often set again as they were, which leaves the glyphs on the GPU as they are.
    if (row.painted.equals(runs)) return
    row.painted.copy(runs)
    row.prepared = 0
  }

  clear(row: Row): void {
    if (row.isPageDrawn) this.setPageDrawn(row, false)
    row.painted.reset()
    row.prepared = 0
  }

  private setPageDrawn(row: Row, isPageDrawn: boolean): void {
    if (row.isPageDrawn) this.page.clear(row)
    row.painted.reset()
    row.isPageDrawn = isPageDrawn
    row.element.style.clipPath = ''
    if (!isPageDrawn) row.leavePage()
  }
}
