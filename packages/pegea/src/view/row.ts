import { part } from './element'
import type { Breaks } from '../layout/wrap'
import { TokenRuns } from '../language/tokens'
import { columnAt, offsetAt } from '../text/columns'
import { labelColumns, type Label } from './labels'

/** Lines up to this length are rendered whole; longer ones only around the visible columns. */
export const LONGEST_WHOLE_LINE = 2000
/** Every character is one or, for a tab, a known number of columns wide. */
const MEASURABLE = /^[\t\x20-\x7e]*$/
/** Characters that nobody can see, but that can break a file. */
const UNUSUAL =
  // oxlint-disable-next-line no-control-regex
  /[\0-\x08\x0a-\x1f\x7f-\x9f\xad\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff\ufff9-\ufffc]/g
/** Hebrew, Arabic, Mongolian and their neighbors, which join their letters or start at the right. */
const JOINED = /[\u0590-\u08ff\u1800-\u18af\ufb1d-\ufdff\ufe70-\ufefc]/
const NO_OFFSETS: readonly number[] = []
const NO_LABELS: readonly Label[] = []

/**
 * What one row of the screen shows: a line, the part of it that fits between two wraps, or the
 * visible part of a very long line.
 */
export class Row {
  line = -1
  /** Which row of a wrapped line this is. */
  segment = 0
  /** Whether the line has more than one row, and where the others start unless that is regular. */
  isWrapped = false
  breaks: Breaks | null = null
  /** Characters in the whole line. */
  length = 0
  /** Offset in the line where this part starts. */
  start = 0
  /** The same as a position in the document. */
  from = 0
  text = ''
  /** The lexer state where this part starts. */
  state = 0
  /** The lexer state where the next line starts, if this part goes to the end of its line. */
  nextState = 0
  /** How many brackets are open at both ends, and whether some of its own stay open. */
  depth = 0
  nextDepth = 0
  isOpening = false
  /** Columns of white space at its start, or -1 without anything else. */
  indent = 0
  /** Whether positions can be computed without asking the browser. */
  measurable = true
  hasTabs = false
  /** Whether only the DOM can draw its text, because letters depend on those around them. */
  isJoined = false
  /** Whether the DOM shows it although a surface draws the other rows. */
  isDomDrawn = false
  /** Offsets of the characters in it that cannot be seen. */
  unusual: readonly number[] = NO_OFFSETS
  stale = true
  /** Where it is on the canvas. */
  top = NaN
  /** Free space above it and on its left in the DOM. */
  gap = 0
  left = 0
  /** How much of it the gutter covers, if the DOM draws it above a surface. */
  clip = 0
  /** Labels and their offsets in the text, in order. */
  labels: readonly Label[] = NO_LABELS
  labelOffsets: readonly number[] = NO_OFFSETS

  /** What the painter wrote last, to write only differences. One node per run, or a single one. */
  readonly painted = new TokenRuns()
  readonly nodes: globalThis.Text[] = []
  paintedText = ''
  /** Spans, a gradient behind a single text, or labels. Only the painter knows which is which. */
  look = 0
  /** Which preparation by the surface is current, or 0 since what it shows has changed. */
  prepared = 0

  /** `slot` is a small number that no other row of the editor has. */
  constructor(readonly slot: number) {}

  #ownElement: HTMLElement | undefined
  /** Whether the element is in the DOM. Asking the DOM takes longer. */
  isInPage = false

  /** What the DOM shows. Rows that a surface draws never need one. */
  get element(): HTMLElement {
    return (this.#ownElement ??= part('row'))
  }

  leavePage(): void {
    if (this.isInPage) this.#ownElement!.remove()
    this.isInPage = false
  }

  /** The column where a long line starts to be rendered. */
  get firstColumn(): number {
    return this.isWrapped ? (this.segment && this.breaks?.indent) || 0 : this.start
  }

  get end(): number {
    return this.start + this.text.length
  }

  get endsLine(): boolean {
    return this.end === this.length
  }

  setText(text: string): void {
    this.text = text
    this.prepared = 0
    this.measurable = MEASURABLE.test(text)
    this.hasTabs = text.includes('\t')
    this.isJoined = !this.measurable && JOINED.test(text)
    let offsets: number[] | undefined
    if (!this.measurable)
      for (let found; (found = UNUSUAL.exec(text));) (offsets ??= []).push(found.index)
    this.unusual = offsets ?? NO_OFFSETS
  }

  clearLabels(): void {
    if (this.labels === NO_LABELS) return
    this.labels = NO_LABELS
    this.prepared = 0
  }

  /** The column of an offset in the text, in front of labels at that place or `behind` them. */
  columnOf(offset: number, tabSize: number, behind = false): number {
    if (this.labels === NO_LABELS)
      return this.hasTabs || !this.measurable ? columnAt(this.text, offset, tabSize) : offset
    let column = 0
    let at = 0
    for (let index = 0; index < this.labels.length; index++) {
      const next = this.labelOffsets[index]!
      if (next > offset || (next === offset && !behind)) break
      column = columnAt(this.text, next, tabSize, at, column) + labelColumns(this.labels[index]!)
      at = next
    }
    return columnAt(this.text, offset, tabSize, at, column)
  }

  /** The offset nearest to a column. */
  offsetOf(target: number, tabSize: number): number {
    if (this.labels === NO_LABELS)
      return this.hasTabs || !this.measurable
        ? offsetAt(this.text, target, tabSize)
        : Math.max(0, Math.min(this.text.length, Math.round(target)))
    return this.#locate(target, tabSize, false)
  }

  /** The label at a column, if there is one. */
  labelAt(target: number, tabSize: number): number {
    return this.#locate(target, tabSize, true)
  }

  // Walk each stretch of text and each label once, even when many labels
  // occupy the same position.
  #locate(target: number, tabSize: number, label: boolean): number {
    let column = 0
    let at = 0
    for (let index = 0; index < this.labels.length; index++) {
      const next = this.labelOffsets[index]!
      const start = columnAt(this.text, next, tabSize, at, column)
      if (target < start) return label ? -1 : offsetAt(this.text, target, tabSize, at, column, next)
      column = start + labelColumns(this.labels[index]!)
      at = next
      if (target < column) return label ? index : at
    }
    return label ? -1 : offsetAt(this.text, target, tabSize, at, column)
  }
}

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
}
