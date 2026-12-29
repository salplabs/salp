import { FADED } from '../language/tokens'
import { mapPosition } from '../model/changes'
import { mainRange } from '../model/selection'
import { columnAt } from '../text/columns'
import { INDENT_SAMPLE, indentStep } from '../text/indent'
import type { Text } from '../text/text'
import { indentedBelow, SOUGHT_AHEAD, type EditorView } from '../view/editorView'
import { GUIDE, GUIDE_ACTIVE } from '../view/palette'

export function guides(view: EditorView) {
  const layers = new Guides(view)
  const unsubscribe = view.model.subscribe(({ before, after, changes }) => {
    if (before === after) return
    if (layers.structure === view.structure && layers.scopedText === before) {
      layers.scopedText = after
      layers.scopedAt = mapPosition(layers.scopedAt, changes, 1)
    }
    for (const { from, insert } of changes)
      if (
        from < INDENT_SAMPLE &&
        (insert.length > 1000 || (!layers.indentStep && insert.lines > 1))
      )
        layers.indentStep = -1
  })
  view.boxPainters.push(layers.paint)
  view.requestRender()
  return () => {
    unsubscribe()
    view.boxPainters.splice(view.boxPainters.indexOf(layers.paint), 1)
    view.requestRender()
  }
}

class Guides {
  constructor(private readonly view: EditorView) {}
  structure = -1
  private tabSize = 0
  readonly paint = () => {
    const { view } = this
    if (this.tabSize !== view.tabSize) {
      this.indentStep = -1
      this.tabSize = view.tabSize
    }
    this.structure = view.structure
    if (view.options.indentGuides !== false) this.placeGuides()
    if (view.options.whitespace) this.placeWhitespace()
  }
  /** Shows a dot for every space and an arrow for every tab. */
  private placeWhitespace(): void {
    const { plan, over, lineHeight } = this.view
    for (let index = plan.firstVisible; index <= plan.lastVisible; index++) {
      const row = this.view.rows.all[index]!
      const top = row.top
      const { text } = row
      for (let at = 0; at < text.length; at++) {
        const code = text.charCodeAt(at)
        if (code !== 32 && code !== 9) continue
        const from = at
        if (code === 32) while (text.charCodeAt(at + 1) === 32) at++
        const shown = code === 9 ? '→' : '·'.repeat(at + 1 - from)
        over.place(FADED, this.view.xOf(row, from, true), top, 0, lineHeight, shown)
      }
    }
  }

  /** Vertical lines at each level of indentation. Lines next to each other share theirs. */
  private placeGuides(): void {
    const { plan, under, lineHeight, charWidth } = this.view
    const { all } = this.view.rows
    if (this.indentStep < 0) this.indentStep = indentStep(this.view.model.text, this.view.tabSize)
    const step = this.indentStep || this.view.tabSize
    const { guideTops } = this
    let open = 0
    let bottom = 0
    for (let index = plan.firstVisible; index <= plan.lastVisible + 1; index++) {
      const row = index <= plan.lastVisible ? all[index]! : undefined
      let depth = 0
      if (row) {
        // Empty lines continue the guides of the lines around them.
        let next = index
        while (next <= plan.lastVisible && all[next]!.indent < 0 && next < index + 8) next++
        const { indent } = all[Math.min(next, plan.lastVisible)]!
        depth = row.segment ? open : Math.max(0, Math.ceil(indent / step))
      }
      const top = row ? row.top : bottom
      // A block between two lines interrupts the guides.
      const kept = top === bottom ? Math.min(depth, open) : 0
      while (open > kept) {
        open--
        const x = Math.round(open * step * charWidth) - this.view.horizontal.base
        under.place(GUIDE, x, guideTops[open]!, 1, bottom - guideTops[open]!)
      }
      while (open < depth) guideTops[open++] = top
      bottom = top + lineHeight
    }
    this.placeActiveGuide(step)
  }
  private readonly guideTops: number[] = []
  /** Columns per level in this file, 0 without any, or -1 if that has to be found out. */
  indentStep = -1

  /** Points out the guide of the block that the caret is in. */
  private placeActiveGuide(step: number): void {
    const { text, selection } = this.view.model
    const { head } = mainRange(selection)
    // The end of the block may have come into view.
    const isUnknown = this.scopeEnd === text.lines && this.view.endOfView > this.scopeSoughtTo
    if (head !== this.scopedAt || text !== this.scopedText || isUnknown) {
      this.scopedAt = head
      this.scopedText = text
      this.scopeSoughtTo = Math.min(text.length, Math.max(head, this.view.endOfView) + SOUGHT_AHEAD)
      this.findScope(head)
    }
    const { scopedLine: line, scopeEnd } = this
    const { layout } = this.view
    if (line < 0 || layout.isHidden(line + 1)) return
    const top = Math.max(this.view.preparedFrom, layout.topOf(line + 1))
    const bottom = Math.min(this.view.preparedTo, layout.topOf(scopeEnd))
    if (bottom <= top) return
    const indent = Math.max(0, columnsOf(text, line, this.view.tabSize))
    const x =
      Math.round(Math.ceil(indent / step) * step * this.view.charWidth) - this.view.horizontal.base
    this.view.under.place(GUIDE_ACTIVE, x, this.view.onCanvas(top), 1, bottom - top)
  }
  scopedAt = -1
  scopedText: Text | undefined
  /** First and last line of the block around the caret, if there is more than one between them. */
  private scopedLine = -1
  private scopeEnd = -1
  private scopeSoughtTo = 0

  private findScope(head: number): void {
    const { text, language } = this.view.model
    this.scopedLine = this.scopeEnd = -1
    if (language.findBrackets) {
      const to = this.scopeSoughtTo
      let from = head
      for (let opener = text.openerBefore(head); opener >= 0; opener = text.openerBefore(opener)) {
        const closer = text.closerAfter(from, to)
        const line = text.lineAt(opener)
        const end = closer < 0 ? text.lines : text.lineAt(closer)
        if (end - line > 1) {
          this.scopedLine = line
          this.scopeEnd = end
          return
        }
        if (closer < 0) return
        from = closer + 1
      }
      return
    }
    const line = text.lineAt(head)
    const header = this.view.lineAround(line, MOST_GUIDED_LINES)
    if (header < 0) return
    const end = header + 1 + indentedBelow(text, header, line - header + MOST_GUIDED_LINES)
    if (end - header < 2) return
    this.scopedLine = header
    this.scopeEnd = Math.min(end, text.lines - 1)
  }
}
/** This has to be found out whenever the caret moves, so farther than a few screens is too far. */
const MOST_GUIDED_LINES = 300

/** Columns of white space at the start of a line. */
function columnsOf(text: Text, line: number, tabSize: number): number {
  const from = text.lineStart(line)
  const start = text.slice(from, Math.min(text.lineEnd(line), from + 256))
  return columnAt(start, Math.max(0, start.search(/\S/)), tabSize)
}
