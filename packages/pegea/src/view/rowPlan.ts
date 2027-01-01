import type { Breaks } from '../layout/wrap'
import type { EditorView } from './editorView'
import { isCaret, mainRange, rangeFrom, rangeTo } from '../model/selection'

/** Extra rows ahead of and behind the scroll direction, for scrolling the page thread can't match. */
const ROWS_AHEAD = 34
const ROWS_BEHIND = 6
/** When fewer than this are left ahead, more are added. Until then, scrolling writes nothing. */
const FEWEST_ROWS_AHEAD = 14

/** The rows that a frame shows, in order. One object is reused for every frame. */
export class RowPlan {
  readonly lines: number[] = []
  readonly segments: number[] = []
  /** Which part of the line a row shows. A line that does not wrap has -1 as its end. */
  readonly starts: number[] = []
  readonly ends: number[] = []
  readonly breaks: (Breaks | null)[] = []
  /** Where the rows are in the document. */
  readonly tops: number[] = []
  length = 0
  /** Of the rows, those from here on up to `lastVisible` are not only there for the selection. */
  firstVisible = 0
  lastVisible = 0
  firstColumn = 0
  lastColumn = 0

  clear(): void {
    this.length = 0
  }

  add(
    line: number,
    segment: number,
    start: number,
    end: number,
    breaks: Breaks | null,
    top: number
  ): void {
    const at = this.length++
    this.breaks[at] = breaks
    this.lines[at] = line
    this.segments[at] = segment
    this.starts[at] = start
    this.ends[at] = end
    this.tops[at] = top
  }

  direction: -1 | 1 = 1
  shownOffset = NaN
  isFar = false

  open(): void {
    this.clear()
    this.firstVisible = 0
    this.lastVisible = -1
    this.shownOffset = NaN
  }

  /** The part of the document that has rows since the last frame. */
  preparedFrom = 0
  preparedTo = 0
  #preparedBase = 0

  /** Whether the DOM has the rows of the current place and enough of those ahead. */
  covers(view: EditorView): boolean {
    const { offset, base } = view.vertical
    const ahead = FEWEST_ROWS_AHEAD * view.lineHeight
    const bottom = offset + view.height
    return (
      base === this.#preparedBase &&
      (this.direction < 0
        ? bottom <= this.preparedTo && Math.max(0, offset - ahead) >= this.preparedFrom
        : offset >= this.preparedFrom &&
          Math.min(view.layout.height, bottom + ahead) <= this.preparedTo)
    )
  }

  /** Decides which rows to show. Lines that were not on the screen before are measured. */
  update(view: EditorView): void {
    const { layout, model, lineHeight } = view
    const scrollDirection = this.direction
    const { offset } = view.vertical
    // A surface only shows what is drawn for the current position, so rows ahead are no use.
    // After a jump, the rows on the screen are all new and come first. Others follow later.
    this.isFar = !(Math.abs(offset - this.shownOffset) < view.height)
    const hasMargins = !view.renderer && !this.isFar
    const before = hasMargins ? (scrollDirection < 0 ? ROWS_AHEAD : ROWS_BEHIND) : 0
    const after = hasMargins ? (scrollDirection > 0 ? ROWS_AHEAD : ROWS_BEHIND) : 0
    const from = Math.max(0, offset - before * lineHeight)
    const to = offset + view.height + after * lineHeight
    this.preparedFrom = from
    this.preparedTo = to
    this.#preparedBase = view.vertical.base
    this.clear()
    this.firstColumn = Math.max(0, view.horizontal.offset / view.charWidth)
    this.lastColumn = (view.horizontal.offset + view.width) / view.charWidth

    let line = layout.lineAt(from)
    // An edit can leave a line with far fewer rows than it had. Then another one is here, and all
    // rows between the two would be planned.
    if (view.wrapColumns)
      for (let last = -1; line !== last; line = layout.lineAt(from)) {
        last = line
        layout.setRows(line, view.rowCount(line))
      }
    let top = layout.topOf(line)
    const firstSegment = Math.max(
      0,
      Math.min(Math.floor((from - top) / lineHeight), layout.rowsOf(line) - 1)
    )
    // Keep both ends of a native selection, once per visible or pinned row.
    let first = -1,
      last = -1,
      firstPart = 0,
      lastPart = 0
    if (view.nativeSelection && view.input.focused) {
      const main = mainRange(model.selection)
      const { text } = model
      const start = rangeFrom(main)
      first = text.lineAt(start)
      if (layout.isHidden(first)) first = -1
      else if (view.wrapColumns) firstPart = view.segmentOf(first, start - text.lineStart(first))
      if (!isCaret(main)) {
        const end = rangeTo(main)
        last = text.lineAt(end)
        if (layout.isHidden(last)) last = -1
        else if (view.wrapColumns) lastPart = view.segmentOf(last, end - text.lineStart(last))
        if (last === first && lastPart === firstPart) last = -1
      }
      if (isPlacedBefore(first, firstPart, line, firstSegment))
        this.#planRow(view, first, firstPart)
      if (isPlacedBefore(last, lastPart, line, firstSegment)) this.#planRow(view, last, lastPart)
    }
    this.firstVisible = this.length
    let segment = firstSegment
    while (line < layout.lineCount && top < to) {
      if (view.wrapColumns && segment === 0) layout.setRows(line, view.rowCount(line))
      const rows = layout.rowsOf(line)
      for (; segment < rows && top + segment * lineHeight < to; segment++)
        this.#planRow(view, line, segment, top, rows)
      segment = 0
      line = layout.moveBy(line, 1)
      top = layout.topOf(line)
    }
    this.lastVisible = this.length - 1
    if (first < 0 && last < 0) return
    const lastLine = this.lines[this.lastVisible]!
    const lastSegment = this.segments[this.lastVisible]!
    if (isPlacedBefore(lastLine, lastSegment, first, firstPart))
      this.#planRow(view, first, firstPart)
    if (isPlacedBefore(lastLine, lastSegment, last, lastPart)) this.#planRow(view, last, lastPart)
  }

  #planRow(
    view: EditorView,
    line: number,
    segment: number,
    lineTop = view.layout.topOf(line),
    rows = view.layout.rowsOf(line)
  ): void {
    if (rows === 1 && !segment) this.add(line, 0, 0, -1, null, lineTop)
    else
      this.add(
        line,
        segment,
        view.segmentStart(line, segment),
        view.segmentStart(line, segment + 1),
        view.breaksOf(line),
        lineTop + segment * view.lineHeight
      )
  }
}

/** Whether the row of a pin comes before another row. A pin at line -1 comes nowhere. */
const isPlacedBefore = (line: number, segment: number, other: number, otherSegment: number) =>
  line >= 0 && other >= 0 && (line < other || (line === other && segment < otherSegment))
