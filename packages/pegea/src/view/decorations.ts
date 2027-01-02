import { FADED, INVALID, PLAIN } from '../language/tokens'
import { bracketPair } from '../model/lineCommands'
import {
  ACTIVE_LINE,
  BLINKING,
  BRACKET_PAIR,
  CARET,
  markStyle,
  OUTLINE,
  paintOf,
  SELECTION
} from './palette'
import { isCaret, mainRange, rangeFrom, rangeTo } from '../model/selection'
import type { Text } from '../text/text'
import { MarkBuffer } from '../marks/markSet'
import { FOLD_WIDTH, type Boxes } from './boxes'
import type { Row } from './row'
import type { EditorView } from './editorView'

/** Room for icons in front of the line numbers. */
export const ICON_WIDTH = 16
export const STRIPE_WIDTH = 3
export const CARET_WIDTH = 2
const UNDERLINE_HEIGHT = 1
const UNUSUAL_PAINT = paintOf(INVALID, OUTLINE)
const WAVE_HEIGHT = 4
/** Characters behind the screen that are searched too, so that few frames of a scroll have to. */
export const SOUGHT_AHEAD = 16_384

/** Paints the layers around the text using the same buffers for every frame. */
export class Decorations {
  readonly marks = new MarkBuffer()
  #hoveredLine = -1

  constructor(private readonly view: EditorView) {}

  open(): void {
    this.#hoveredLine = this.#pairedAt = -1
    this.#pairedText = this.#pair = undefined
  }

  hoverGutter(line: number): void {
    const hoveredLine = this.#hoveredLine
    if (line === hoveredLine) return
    this.#hoveredLine = line
    if (this.view.gutterHint || line < 0 !== hoveredLine < 0) this.view.requestRender()
  }

  /** Everything but the text: selections, marks, guides, icons and carets. */
  paint(): void {
    const { view } = this
    const { under, over, carets, icons } = view
    under.start()
    over.start()
    carets.start()
    icons.start()
    const { firstVisible, lastVisible } = view.plan
    if (lastVisible >= firstVisible) {
      const { all } = view.rows
      const from = all[firstVisible]!.from
      const last = all[lastVisible]!
      const to = last.from + last.text.length
      this.#placeActiveLine()
      this.#placeMarks(from, to)
      for (let i = 0; i < view.boxPainters.length; i++) view.boxPainters[i]!()
      this.#placeSelection(from, to)
      this.#placeBracketPair(from, to)
      this.#placeUnusual()
      this.#placeFolds()
      const hinted = view.gutterHint && view.rows.get(this.#hoveredLine)
      if (hinted) this.#placeIcon(view.gutterHint!.paint, view.gutterHint!.icon, hinted)
      const composed = view.input.composed
      if (composed && !view.nativeSelection)
        this.#placeRange(composed.from, composed.to, over, PLAIN, view.lineHeight - 3, 1, false)
    }
    under.finish()
    over.finish()
    carets.finish()
    icons.finish()
  }

  #placeActiveLine(): void {
    const { view } = this
    const { ranges } = view.model.selection
    if (ranges.length > 1 || !isCaret(ranges[0]!) || view.options.activeLine === false) return
    const row = view.rowOf(ranges[0]!.head)
    if (row) this.#placeLine(view.under, ACTIVE_LINE, row)
  }

  #placeLine(boxes: Boxes, paint: number, row: Row): void {
    const { view } = this
    const width = Math.max(view.horizontal.elementSize, view.width)
    boxes.place(paint, -view.gutterWidth, row.top, width, view.lineHeight)
  }

  #placeMarks(visibleFrom: number, visibleTo: number): void {
    const { view, marks } = this
    const { rows, plan, lineHeight, under, over, icons } = view
    const { all } = rows
    for (let at = 0; at < view.shownMarks.length; at++) {
      const set = view.shownMarks[at]!
      if (!set.length) continue
      marks.clear()
      set.collect(visibleFrom, visibleTo, marks)
      for (let index = 0; index < marks.length; index++) {
        const { place, paint, icon } = markStyle(marks.value[index]!)
        const from = marks.from[index]!
        const to = marks.to[index]!
        if (place === 'text') this.#placeRange(from, to, under, paint, 0, lineHeight, false)
        else if (place === 'under') {
          const height = paint > 255 ? WAVE_HEIGHT : UNDERLINE_HEIGHT
          this.#placeRange(from, to, over, paint, lineHeight - height - 1, height, true)
        } else if (place === 'through')
          this.#placeRange(from, to, over, paint, lineHeight / 2, UNDERLINE_HEIGHT, true)
        else
          for (let at = this.#firstRowFrom(from); at <= plan.lastVisible; at++) {
            const row = all[at]!
            if (row.from > to) break
            if (place === 'line') this.#placeLine(under, paint, row)
            else if (place === 'stripe') icons.place(paint, 0, row.top, STRIPE_WIDTH, lineHeight)
            else if (place === 'seam') {
              const edge = row.from === from ? 0 : lineHeight
              const top = row.top + edge - STRIPE_WIDTH / 2
              icons.place(paint, 0, top, STRIPE_WIDTH * 2, STRIPE_WIDTH)
              break
            } else if (row.from <= from && !row.segment) {
              this.#placeIcon(paint, icon ?? '●', row)
              break
            }
          }
      }
    }
  }

  #placeIcon(paint: number, icon: string, row: Row): void {
    const { view } = this
    view.icons.place(paint, STRIPE_WIDTH + 1, row.top, ICON_WIDTH, view.lineHeight, icon)
  }

  /** The first visible row that shows a position or something behind it. */
  #firstRowFrom(position: number): number {
    const { view } = this
    const { all } = view.rows
    let low = view.plan.firstVisible
    let high = view.plan.lastVisible
    while (low < high) {
      const middle = (low + high) >> 1
      const row = all[middle]!
      if (row.from + row.text.length < position) low = middle + 1
      else high = middle
    }
    return low
  }

  /** Places a box for the part of a range in each row. */
  #placeRange(
    from: number,
    to: number,
    boxes: Boxes,
    paint: number,
    offset: number,
    height: number,
    showsEmpty: boolean,
    showsBreaks = false
  ): void {
    const { view } = this
    const { all } = view.rows
    for (let index = this.#firstRowFrom(from); index <= view.plan.lastVisible; index++) {
      const row = all[index]!
      if (row.from > to) return
      const rowTo = row.from + row.text.length
      const start = Math.max(from, row.from)
      const end = Math.min(to, rowTo)
      if (end < start) continue
      if (row.isJoined && end > start) {
        const range = view.shapedRange(row, start - row.from, end - row.from)
        const left = view.content.getBoundingClientRect().left
        for (const rect of range.getClientRects())
          if (rect.width) boxes.place(paint, rect.left - left, row.top + offset, rect.width, height)
        if (showsBreaks && to > rowTo && row.endsLine)
          boxes.place(
            paint,
            view.xOf(row, row.text.length),
            row.top + offset,
            view.charWidth / 2,
            height
          )
        continue
      }
      const x1 = view.xOf(row, start - row.from, true)
      let x2 = end > start ? view.xOf(row, end - row.from) : x1
      // Shows that the line break is selected too.
      if (showsBreaks && to > rowTo && row.endsLine) x2 += view.charWidth / 2
      // Problems at a single place still have to be visible, but not next to those in the text.
      if (x2 <= x1 && showsEmpty && from === to) x2 = x1 + view.charWidth
      if (x2 > x1) boxes.place(paint, x1, row.top + offset, x2 - x1, height)
    }
  }

  #placeSelection(visibleFrom: number, visibleTo: number): void {
    const { view } = this
    const { carets, lineHeight } = view
    const { ranges } = view.model.selection
    // Ranges are sorted, so the first visible one can be found without looking at all of them.
    let index = 0
    for (let high = ranges.length; index < high;) {
      const middle = (index + high) >> 1
      if (rangeTo(ranges[middle]!) < visibleFrom) index = middle + 1
      else high = middle
    }
    for (; index < ranges.length; index++) {
      const range = ranges[index]!
      const from = rangeFrom(range)
      if (from > visibleTo) break
      if (!isCaret(range))
        this.#placeRange(from, rangeTo(range), view.under, SELECTION, 0, lineHeight, false, true)
      const { head } = range
      if (head < visibleFrom || head > visibleTo) continue
      const row = view.rowOf(head)
      if (!row) continue
      const x = view.xOf(row, head - row.from)
      const top = row.top
      carets.place(paintOf(CARET, BLINKING), Math.max(0, x - 1), top, CARET_WIDTH, lineHeight)
    }
  }

  /** Frames the bracket next to the caret and the one that it belongs to. */
  #placeBracketPair(from: number, to: number): void {
    const { view } = this
    const { text, selection } = view.model
    const range = mainRange(selection)
    if (!view.model.language.findBrackets || !isCaret(range) || !view.input.focused) return
    let pair = this.#pair
    const seen = Math.max(range.head, view.endOfView)
    // The other one may have come into view.
    const isUnknown = pair && pair.to < 0 && seen > this.#pairSoughtTo
    const hasMoved = range.head !== this.#pairedAt || text !== this.#pairedText
    if (hasMoved) pair = undefined
    if ((hasMoved || isUnknown) && view.knowsBrackets(seen)) {
      this.#pairedAt = range.head
      this.#pairedText = text
      this.#pairSoughtTo = Math.min(text.length, seen + SOUGHT_AHEAD)
      pair = bracketPair(text, range.head, this.#pairSoughtTo)
    }
    this.#pair = pair
    if (!pair) return
    this.#placeFrame(pair.from, from, to)
    this.#placeFrame(pair.to, from, to)
  }

  #pairedAt = -1
  #pairedText: Text | undefined
  #pairSoughtTo = 0
  #pair: { readonly from: number; readonly to: number } | undefined

  #placeFrame(position: number, from: number, to: number): void {
    const { view } = this
    if (position < from || position >= to) return
    const paint = paintOf(BRACKET_PAIR, OUTLINE)
    this.#placeRange(position, position + 1, view.under, paint, 1, view.lineHeight - 2, false)
  }

  /** Points out characters that nobody could see otherwise. */
  #placeUnusual(): void {
    const { view } = this
    const { plan, over, lineHeight } = view
    for (let index = plan.firstVisible; index <= plan.lastVisible; index++) {
      const row = view.rows.all[index]!
      const { unusual } = row
      for (let at = 0; at < unusual.length; at++) {
        const offset = unusual[at]!
        const left = view.xOf(row, offset)
        const width = Math.max(3, view.xOf(row, offset + 1) - left)
        over.place(UNUSUAL_PAINT, left, row.top + 2, width, lineHeight - 4)
      }
    }
  }

  #placeFolds(): void {
    const { view } = this
    if (view.options.folding === false) return
    const { layout, plan, icons, lineHeight } = view
    const { all } = view.rows
    const hoversGutter = this.#hoveredLine >= 0
    if (!hoversGutter && !layout.isFolded) return
    const hasBrackets = view.colorsBrackets
    for (let index = plan.firstVisible; index <= plan.lastVisible; index++) {
      const row = all[index]!
      if (row.segment) continue
      const isFolded = layout.hiddenBelow(row.line) > 0
      if (!isFolded) {
        if (!hoversGutter) continue
        const below = all[index + 1]
        const isOpening = hasBrackets
          ? row.isOpening
          : row.indent >= 0 && !!below && below.indent > row.indent
        if (!isOpening && !view.foldSource?.(row.line)) continue
      }
      icons.place(
        isFolded ? PLAIN : FADED,
        view.gutterWidth - FOLD_WIDTH + 3,
        row.top,
        FOLD_WIDTH,
        lineHeight,
        isFolded ? '›' : '⌄'
      )
    }
  }
}
