import { register } from '../features/register'
import { FADED } from '../language/tokens'
import { mainRange } from '../model/selection'
import { columnAt } from '../text/columns'
import { INDENT_SAMPLE, indentStep, LineReader, linePrefix } from '../text/indent'
import type { Text } from '../text/text'
import { SOUGHT_AHEAD } from '../view/decorations'
import type { EditorView } from '../view/editorView'
import { GUIDE, GUIDE_ACTIVE } from '../view/palette'

export function guides(view: EditorView) {
  const layers = new Guides(view)
  const unsubscribe = view.model.subscribe(({ changes }) => {
    for (const { from, insert } of changes)
      if (
        from < INDENT_SAMPLE &&
        (insert.length > 1000 || (!layers.indentStep && insert.lines > 1))
      )
        layers.indentStep = -1
  })
  const forgetPainter = register(view.boxPainters, layers.paint)
  view.requestRender()
  return () => {
    unsubscribe()
    forgetPainter()
    view.requestRender()
  }
}

class Guides {
  constructor(private readonly view: EditorView) {}
  #tabSize = 0
  readonly paint = () => {
    const { view } = this
    if (this.#tabSize !== view.tabSize) {
      this.indentStep = -1
      this.#tabSize = view.tabSize
    }
    if (view.options.indentGuides !== false) this.#placeGuides()
    if (view.options.whitespace) this.#placeWhitespace()
  }
  /** Shows a dot for every space and an arrow for every tab. */
  #placeWhitespace(): void {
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
  #placeGuides(): void {
    const { plan, under, lineHeight, charWidth } = this.view
    const { all } = this.view.rows
    if (this.indentStep < 0) this.indentStep = indentStep(this.view.model.text, this.view.tabSize)
    const step = this.indentStep || this.view.tabSize
    const guideTops = this.#guideTops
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
    this.#placeActiveGuide(step)
  }
  readonly #guideTops: number[] = []
  /** Columns per level in this file, 0 without any, or -1 if that has to be found out. */
  indentStep = -1

  /** Points out the guide of the block that the caret is in. */
  #placeActiveGuide(step: number): void {
    const { view } = this
    const { text, selection, language } = view.model
    const { head } = mainRange(selection)
    const seen = Math.max(head, view.endOfView)
    // The end of the block may have come into view.
    const isUnknown = this.#scopeEnd === text.lines && seen > this.#scopeSoughtTo
    const hasMoved = head !== this.#scopedAt || text !== this.#scopedText
    if (hasMoved) this.#scopedLine = this.#scopeEnd = -1
    if ((hasMoved || isUnknown) && (!language.findBrackets || view.knowsBrackets(seen))) {
      this.#scopedAt = head
      this.#scopedText = text
      this.#scopeSoughtTo = Math.min(text.length, seen + SOUGHT_AHEAD)
      this.#findScope(head)
    }
    const line = this.#scopedLine
    const scopeEnd = this.#scopeEnd
    const { layout } = view
    if (line < 0 || layout.isHidden(line + 1)) return
    const top = Math.max(view.plan.preparedFrom, layout.topOf(line + 1))
    const bottom = Math.min(view.plan.preparedTo, layout.topOf(scopeEnd))
    if (bottom <= top) return
    const start = linePrefix(text, line)
    const indent = columnAt(start, Math.max(0, start.search(/\S/)), view.tabSize)
    const x = Math.round(Math.ceil(indent / step) * step * view.charWidth) - view.horizontal.base
    view.under.place(GUIDE_ACTIVE, x, view.onCanvas(top), 1, bottom - top)
  }
  #scopedAt = -1
  #scopedText: Text | undefined
  /** First and last line of the block around the caret, if there is more than one between them. */
  #scopedLine = -1
  #scopeEnd = -1
  #scopeSoughtTo = 0

  #findScope(head: number): void {
    const { text, language } = this.view.model
    let line = 0
    let end = 0
    if (language.findBrackets) {
      const openers: number[] = []
      const closers: number[] = []
      text.openerBefore(head, openers)
      text.closerAfter(head, this.#scopeSoughtTo, closers)
      // Blocks within a line have no guide, so this goes out to the first that has more of them.
      for (let index = 0; end - line < 2; index++) {
        if (index === openers.length || index > MOST_GUIDED_LINES) return
        line = text.lineAt(openers[index]!)
        end = index < closers.length ? text.lineAt(closers[index]!) : text.lines
      }
    } else {
      const reader = new LineReader(text)
      const inner = text.lineAt(head)
      line = reader.around(inner, MOST_GUIDED_LINES)
      if (line < 0) return
      end = line + 1 + reader.below(line, inner - line + MOST_GUIDED_LINES)
      end = Math.min(end, text.lines - 1)
    }
    this.#scopedLine = line
    this.#scopeEnd = end
  }
}
/** This has to be found out whenever the caret moves, so farther than a few screens is too far. */
const MOST_GUIDED_LINES = 300
