import type { Language } from '../language/language'
import { TokenRuns } from '../language/tokens'
import type { Update } from '../model/editorModel'
import type { Text as DocumentText } from '../text/text'
import type { Painter } from './painter'

/** Lines up to this length are rendered whole; longer ones only around the visible columns. */
export const LONGEST_WHOLE_LINE = 2000
/** The rendered part of a long line starts and ends at multiples of this. */
const PART_SIZE = 512

/** Every character is one or, for a tab, a known number of columns wide. */
const MEASURABLE = /^[\t\x20-\x7e]*$/

/** A rendered line, or the visible part of a very long one. */
export class Row {
  readonly element = document.createElement('div')
  line = -1
  /** Characters in the whole line. */
  length = 0
  /** Offset in the line where the rendered part starts. */
  start = 0
  text = ''
  /** The lexer state where the rendered part starts. */
  state = 0
  /** Whether positions can be computed without asking the browser. */
  measurable = true
  hasTabs = false
  stale = true
  top = NaN
  left = NaN

  /** What the painter wrote last, to write only differences. One node or range per run. */
  readonly painted = new TokenRuns()
  readonly nodes: globalThis.Text[] = []
  readonly ranges: (AbstractRange | null)[] = []
  paintedText = ''

  constructor() {
    this.element.className = 'salp-code-row'
  }

  setText(text: string): void {
    this.text = text
    this.measurable = MEASURABLE.test(text)
    this.hasTabs = text.includes('\t')
  }
}

/** The visible part of the document. One object is reused for every frame. */
export interface RowWindow {
  firstLine: number
  lastLine: number
  /**
   * Lines that stay rendered while scrolled away, because the native selection starts and ends
   * there; -1 without one. The first is never after the last.
   */
  firstPinned: number
  lastPinned: number
  firstColumn: number
  lastColumn: number
}

/** Keeps the rendered rows in document order and reuses them while scrolling. */
export class Rows {
  /** Rendered rows, sorted by line. All but pinned ones are consecutive. */
  private live: Row[] = []
  /** The array that `live` was before, to be filled for the next frame. */
  private previous: Row[] = []
  private readonly spare: Row[] = []
  /** Columns of the longest line seen so far, for the width of the canvas. */
  widestColumn = 0
  /** While an IME edits a row, its nodes must stay as they are. */
  composing = false

  constructor(
    private readonly container: HTMLElement,
    private readonly painter: Painter,
    private readonly language: Language,
    private readonly tabSize: number
  ) {}

  get all(): readonly Row[] {
    return this.live
  }

  get(line: number): Row | undefined {
    const { live } = this
    // Consecutive rows make the first guess right, except after a pinned row.
    const guess = live.length ? live[line - live[0]!.line] : undefined
    if (guess?.line === line) return guess
    let low = 0
    let high = live.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (live[middle]!.line < line) low = middle + 1
      else high = middle
    }
    const row = live[low]
    return row?.line === line ? row : undefined
  }

  /** The row that contains a DOM node. */
  containing(node: Node | null): Row | undefined {
    while (node && node.parentNode !== this.container) node = node.parentNode
    return node ? this.live.find(row => row.element === node) : undefined
  }

  /** Moves rows along with their lines, so inserting a line does not rewrite those below it. */
  apply({ before, changes }: Update): void {
    for (let index = changes.length - 1; index >= 0; index--) {
      const { from, to, insert } = changes[index]!
      const first = before.lineAt(from)
      const last = before.lineAt(to)
      const added = insert.lines - 1 - (last - first)
      let kept = 0
      for (const row of this.live) {
        if (row.line > first && row.line <= last) {
          this.spare.push(row)
          continue
        }
        if (row.line === first) row.stale = true
        else if (row.line > last) row.line += added
        this.live[kept++] = row
      }
      this.live.length = kept
    }
  }

  /** Renders the lines of a window. `textChanged` rechecks rows whose own text did not change. */
  update(text: DocumentText, window: RowWindow, textChanged: boolean): void {
    const { firstLine, lastLine, firstPinned, lastPinned } = window
    const { live: old, previous: live, spare } = this

    let kept = 0
    for (let index = 0; index < old.length; index++) {
      const row = old[index]!
      const { line } = row
      if ((line >= firstLine && line <= lastLine) || line === firstPinned || line === lastPinned)
        old[kept++] = row
      else spare.push(row)
    }

    const above =
      Number(firstPinned >= 0 && firstPinned < firstLine) +
      Number(lastPinned > firstPinned && lastPinned < firstLine)
    const below =
      Number(lastPinned > lastLine) + Number(firstPinned > lastLine && firstPinned < lastPinned)
    const windowEnd = above + lastLine - firstLine + 1
    live.length = windowEnd + below
    let next: Node | null = null
    // Backwards, because kept rows are already in document order: a new row needs one insertion.
    for (let index = live.length - 1; index >= 0; index--) {
      const line =
        index < above
          ? index === 0
            ? firstPinned
            : lastPinned
          : index < windowEnd
            ? firstLine + index - above
            : index === live.length - 1
              ? lastPinned
              : firstPinned
      let row = kept > 0 ? old[kept - 1]! : undefined
      let isPlaced = true
      if (row?.line === line) kept--
      else {
        row = spare.pop() ?? new Row()
        row.line = line
        row.stale = true
        isPlaced = false
      }
      live[index] = row
      const { element } = row
      if (this.painter.inPage || line === firstPinned || line === lastPinned) {
        if (!isPlaced || !element.parentNode) {
          this.container.insertBefore(element, next)
          row.stale = true
        }
        next = element
      } else if (element.parentNode) element.remove()
    }
    old.length = 0
    this.live = live
    this.previous = old

    // If a row starts in the same lexer state as before, so do the unchanged rows right below it.
    let recheck = textChanged
    let lineAbove = -1
    for (let index = 0; index < live.length; index++) {
      const row = live[index]!
      if (row.line !== lineAbove + 1) recheck = textChanged
      lineAbove = row.line
      if (row.stale) {
        this.fill(row, text, window)
        recheck = textChanged
      } else if (row.length > LONGEST_WHOLE_LINE) this.fill(row, text, window)
      else if (recheck) recheck = this.recolor(row, text)
    }
    // Rows that were not needed again leave the page. Those from earlier frames already have.
    for (let index = spare.length - 1; index >= 0; index--) {
      const row = spare[index]!
      if (row.line < 0) break
      row.line = -1
      row.element.remove()
      this.painter.clear(row)
    }
  }

  /** Writes a row again whose nodes the browser changed. */
  repair(row: Row): void {
    this.painter.clear(row)
    row.stale = true
  }

  dispose(): void {
    for (const row of this.live) this.painter.clear(row)
  }

  /** Returns whether the lexer state changed. */
  private recolor(row: Row, text: DocumentText): boolean {
    const state = text.stateAt(text.lineStart(row.line))
    if (state === row.state) return false
    row.state = state
    this.painter.paint(row, this.language, this.composing)
    return true
  }

  private fill(row: Row, text: DocumentText, window: RowWindow): void {
    const from = text.lineStart(row.line)
    const length = text.lineEnd(row.line) - from
    let start = 0
    let end = length
    if (length > LONGEST_WHOLE_LINE) {
      const first = Math.max(0, Math.floor(window.firstColumn / PART_SIZE) - 1)
      const last = Math.ceil(window.lastColumn / PART_SIZE) + 1
      start = Math.min(first * PART_SIZE, Math.max(0, length - PART_SIZE))
      end = Math.min(length, last * PART_SIZE)
    }
    const state = text.stateAt(from + start)
    if (!row.stale && start === row.start && end - start === row.text.length && state === row.state)
      return
    const content = text.slice(from + start, from + end)
    if (content !== row.text) row.setText(content)
    row.stale = false
    row.length = length
    row.start = start
    row.state = state
    this.widestColumn = Math.max(this.widestColumn, length * (row.hasTabs ? this.tabSize : 1))
    this.painter.paint(row, this.language, this.composing)
  }
}
