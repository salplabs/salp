import type { Language } from '../language/language'
import {
  AFTER_LABEL,
  BRACKET,
  BRACKET_COLORS,
  BRACKET_UNMATCHED,
  runEnd,
  runRole,
  TokenRuns
} from '../language/tokens'
import { MarkBuffer, type MarkSet } from '../marks/markSet'
import type { Update } from '../model/document'
import { columnAt } from '../text/columns'
import { BracketList } from '../text/reading'
import type { Text as DocumentText } from '../text/text'
import type { Label, LabelSet } from './labels'
import type { Painter } from './painter'
import { LONGEST_WHOLE_LINE, Row, type RowPlan } from './row'

/** The rendered part of a long line starts and ends at multiples of this. */
const PART_SIZE = 512
/** Stands for the lines that a folded one hides. */
const FOLD_LABEL: Label = { text: ' ⋯ ' }

/** Filled anew for each painted row. */
let runs = new TokenRuns()
let spareRuns = new TokenRuns()
const marks = new MarkBuffer()
const brackets = new BracketList()

function swapRuns(): void {
  spareRuns.endOverlay(runs)
  const under = runs
  runs = spareRuns
  spareRuns = under
}

export interface RowOptions {
  language(): Language
  tabSize(): number
  /** Whether brackets get colors by their depth. */
  colorsBrackets(): boolean
  /** How many lines are hidden below a line. */
  hiddenBelow?(line: number): number
}

/** Keeps the rendered rows in document order and reuses them while scrolling. */
export class Rows {
  /** Rendered rows, in order. All but those for the selection are consecutive. */
  #live: Row[] = []
  /** The array that `live` was before, to be filled for the next frame. */
  #previous: Row[] = []
  readonly #spare: Row[] = []
  #created = 0
  /** Columns of the longest line seen so far, for the width of the canvas. */
  widestColumn = 0
  #widestLine = -1
  /** Whether the longest line may have become shorter, so that the visible ones have to tell. */
  #isWidestStale = false
  /** Marks whose values are the roles of their text, instead of those that the lexer found. */
  readonly colors: MarkSet[] = []
  readonly labels: LabelSet[] = []
  /** Set to paint all rows again. */
  isOutdated = false

  constructor(
    private readonly container: HTMLElement,
    private painter: Painter,
    private readonly options: RowOptions
  ) {}

  /** Has another painter write all rows again. */
  setPainter(painter: Painter): void {
    for (const row of this.#live) this.repair(row)
    for (const row of this.#spare) this.repair(row)
    this.painter = painter
  }

  /** Has the rows show another text, in the elements and buffers that they have. */
  open(): void {
    // A single short slice in a spare row can keep the entire previous
    // file alive. Keep the nodes and token buffers, release the strings.
    for (const pool of [this.#live, this.#spare])
      for (const row of pool) {
        row.stale = true
        row.setText('')
        row.paintedText = ''
        row.clearLabels()
      }
    this.widestColumn = 0
    this.#widestLine = -1
    this.#isWidestStale = false
  }

  get all(): readonly Row[] {
    return this.#live
  }

  get(line: number, segment = 0): Row | undefined {
    const live = this.#live
    let low = 0
    let high = live.length
    while (low < high) {
      const middle = (low + high) >> 1
      const row = live[middle]!
      if (row.line < line || (row.line === line && row.segment < segment)) low = middle + 1
      else high = middle
    }
    const row = live[low]
    return row?.line === line && row.segment === segment ? row : undefined
  }

  /** The row that shows an offset of a line. At a wrap, that is the one below it. */
  containing(line: number, offset: number): Row | undefined {
    const live = this.#live
    for (let index = live.length - 1; index >= 0; index--) {
      const row = live[index]!
      if (row.line === line && (row.start <= offset || row.segment === 0)) {
        // A row that is missing in between must not be mistaken for this one.
        return offset <= row.end || !row.isWrapped || row.endsLine ? row : undefined
      }
      if (row.line < line) return undefined
    }
    return undefined
  }

  /** The row that contains a DOM node. */
  holding(node: Node | null): Row | undefined {
    while (node && node.parentNode !== this.container) node = node.parentNode
    return node ? this.#live.find(row => row.element === node) : undefined
  }

  /** Makes room for a line, or without one for a scroll position. */
  widen(columns: number, line = -1): void {
    if (columns < this.widestColumn) return
    this.widestColumn = columns
    this.#widestLine = line
  }

  #fit(row: Row): void {
    const { length } = row.text
    // Of a long line only a part is known. The rest counts as one column per character.
    if (!row.isWrapped)
      this.widen(row.length - length + row.columnOf(length, this.options.tabSize(), true), row.line)
  }

  /** Moves rows along with their lines, so inserting a line does not rewrite those below it. */
  apply({ before, changes }: Update): void {
    for (let index = changes.length - 1; index >= 0; index--) {
      const { from, to, insert } = changes[index]!
      const first = before.lineAt(from)
      const last = from === to ? first : before.lineAt(to)
      const added = insert.lines - 1 - (last - first)
      if (this.#widestLine > last) this.#widestLine += added
      else if (this.#widestLine >= first || this.#widestLine < 0) this.#isWidestStale = true
      const live = this.#live
      let kept = 0
      for (let at = 0; at < live.length; at++) {
        const row = live[at]!
        if (row.line > first && row.line <= last) {
          this.#spare.push(row)
          continue
        }
        if (row.line === first) row.stale = true
        else if (row.line > last) row.line += added
        live[kept++] = row
      }
      if (kept < live.length) live.length = kept
    }
  }

  /** Renders the rows of a plan. `textChanged` rechecks rows whose own text did not change. */
  update(text: DocumentText, plan: RowPlan, textChanged: boolean): void {
    const old = this.#live,
      live = this.#previous,
      spare = this.#spare

    // Both are sorted, so what is no longer needed is found by going through them side by side.
    let kept = 0
    let next = 0
    for (let index = 0; index < old.length; index++) {
      const row = old[index]!
      while (next < plan.length && isBefore(plan, next, row)) next++
      if (
        next < plan.length &&
        plan.lines[next] === row.line &&
        plan.segments[next] === row.segment
      )
        old[kept++] = row
      else spare.push(row)
    }

    live.length = plan.length
    let below: Node | null = null
    // Backwards, because kept rows are already in document order: a new row needs one insertion.
    for (let index = plan.length - 1; index >= 0; index--) {
      const line = plan.lines[index]!
      const segment = plan.segments[index]!
      let row = kept > 0 ? old[kept - 1]! : undefined
      let isPlaced = true
      if (row?.line === line && row.segment === segment) kept--
      else {
        row = spare.pop() ?? new Row(this.#created++)
        row.line = line
        row.segment = segment
        row.stale = true
        isPlaced = false
      }
      live[index] = row
      row.isWrapped = plan.ends[index]! >= 0
      row.breaks = plan.breaks[index]!
      if (this.painter.inPage || row.isDomDrawn) {
        const { element } = row
        // Screen readers and selection handles go by the order in the page, not on the screen. A
        // row only moves when it has to, as the page then works out all of its styles again.
        if (!row.isInPage || (!isPlaced && element.nextSibling !== below)) {
          this.container.insertBefore(element, below)
          row.isInPage = true
          row.stale = true
        }
        below = element
      } else row.leavePage()
    }
    // It keeps its rows until the next frame, so that it need not grow again then.
    this.#live = live
    this.#previous = old
    this.#paintRows(text, plan, textChanged || this.isOutdated)
    if (this.#isWidestStale) {
      this.#isWidestStale = false
      this.widestColumn = 0
      for (let index = 0; index < live.length; index++) this.#fit(live[index]!)
    }

    // Rows that were not needed again leave the DOM, but keep their nodes for when they return.
    // Those from earlier frames already have.
    for (let index = spare.length - 1; index >= 0; index--) {
      const row = spare[index]!
      if (row.line < 0) break
      row.line = -1
      row.leavePage()
    }
  }

  /** Lines at both ends of the native selection, which have to be in the DOM. */
  readonly pinned = { first: -1, firstSegment: 0, last: -1, lastSegment: 0 }

  #paintRows(text: DocumentText, plan: RowPlan, isChanged: boolean): void {
    const live = this.#live,
      isOutdated = this.isOutdated
    this.isOutdated = false
    // If a row starts in the same lexer state as before, so do the unchanged rows right below it.
    let recheck = isChanged
    let above: Row | undefined
    for (let index = 0; index < live.length; index++) {
      const row = live[index]!
      const isSameLine = above?.line === row.line && above.segment === row.segment - 1
      if (!isSameLine && !(above?.line === row.line - 1 && above.endsLine)) {
        above = undefined
        recheck = isChanged
      }
      if (row.segment === 0)
        row.from = above ? above.from + above.length - above.start + 1 : text.lineStart(row.line)
      else row.from = text.lineStart(row.line) + plan.starts[index]!
      if (row.stale || isOutdated) {
        this.#fill(row, above, text, plan, index, isOutdated)
        recheck = isChanged
      } else if (row.length > LONGEST_WHOLE_LINE && !row.isWrapped)
        this.#fill(row, above, text, plan, index, isOutdated)
      else if (recheck) recheck = this.#recolor(row, above, text)
      above = row
    }
  }

  /** Writes a row again whose nodes the browser changed. */
  repair(row: Row): void {
    this.painter.clear(row)
    row.stale = true
  }

  dispose(): void {
    for (const row of this.#live) this.painter.clear(row)
  }

  /** The lexer state where a row starts. The row above it may already know. */
  #stateBelow(above: Row | undefined, text: DocumentText, row: Row): number {
    return above && row.segment === 0 ? above.nextState : text.stateAt(row.from)
  }

  #depthBelow(above: Row | undefined, text: DocumentText, row: Row): number {
    const { findBrackets } = this.options.language()
    if (!findBrackets || !this.options.colorsBrackets()) return 0
    return above ? above.nextDepth : text.depthAt(row.from)
  }

  /** Returns whether the lexer state or depth changed. */
  #recolor(row: Row, above: Row | undefined, text: DocumentText): boolean {
    const state = this.#stateBelow(above, text, row)
    const depth = this.#depthBelow(above, text, row)
    if (state === row.state && depth === row.depth) return false
    row.state = state
    row.depth = depth
    this.#paint(row, text)
    return true
  }

  #fill(
    row: Row,
    above: Row | undefined,
    text: DocumentText,
    plan: RowPlan,
    index: number,
    marksChanged: boolean
  ): void {
    const lineStart = row.from - (row.segment ? plan.starts[index]! : 0)
    const length = text.lineEnd(row.line) - lineStart
    let start = plan.starts[index]!
    let end = plan.ends[index]!
    if (end < 0) {
      end = length
      if (length > LONGEST_WHOLE_LINE) {
        const first = Math.max(0, Math.floor(plan.firstColumn / PART_SIZE) - 1)
        const last = Math.ceil(plan.lastColumn / PART_SIZE) + 1
        start = Math.min(first * PART_SIZE, Math.max(0, length - PART_SIZE))
        end = Math.min(length, last * PART_SIZE)
        // Keep both halves of a surrogate together at horizontal clipping boundaries.
        if (
          start &&
          text.slice(lineStart + start - 1, lineStart + start + 1).codePointAt(0)! > 65535
        )
          start--
        if (
          end < length &&
          text.slice(lineStart + end - 1, lineStart + end + 1).codePointAt(0)! > 65535
        )
          end++
      }
    }
    const isWhole = start === 0 && row.segment === 0
    row.from = lineStart + start
    const state = isWhole ? this.#stateBelow(above, text, row) : text.stateAt(row.from)
    const depth = isWhole || row.segment ? this.#depthBelow(above, text, row) : 0
    if (
      !row.stale &&
      start === row.start &&
      end - start === row.text.length &&
      state === row.state &&
      depth === row.depth
    ) {
      if (marksChanged) this.#paint(row, text)
      return
    }
    const content = text.slice(row.from, lineStart + end)
    if (start !== row.start) row.prepared = 0
    if (content !== row.text) row.setText(content)
    row.stale = false
    row.length = length
    row.start = start
    row.state = state
    row.depth = depth
    const tabSize = this.options.tabSize()
    const indent = content.search(/[^ \t]/)
    row.indent = indent > 0 && row.hasTabs ? columnAt(content, indent, tabSize) : indent
    this.#paint(row, text)
  }

  #paint(row: Row, document: DocumentText): void {
    const { text } = row
    const language = this.options.language()
    runs.reset()
    row.nextState = language.tokenize(text, row.state, runs, document, row)
    runs.finish(text.length)
    if (language.findBrackets && this.options.colorsBrackets()) {
      brackets.count = 0
      language.findBrackets(text, 0, text.length, row.state, brackets)
      const { data, count } = brackets
      let { depth } = row
      let lowest = depth
      spareRuns.reset()
      for (let index = 0; index < count; index++) {
        const at = data[index]! >> 1
        const isClosing = data[index]! & 1
        if (isClosing) depth--
        if (depth < lowest) lowest = depth
        const role = depth < 0 ? BRACKET_UNMATCHED : BRACKET + (depth % BRACKET_COLORS)
        spareRuns.overlay(runs, at, at + 1, role)
        if (!isClosing) depth++
      }
      row.nextDepth = depth
      row.isOpening = depth > lowest
      if (count) swapRuns()
    }
    const to = row.from + text.length
    for (let at = 0; at < this.colors.length; at++) {
      const colors = this.colors[at]!
      marks.clear()
      colors.collect(row.from, to, marks)
      if (!marks.length) continue
      spareRuns.reset()
      for (let index = 0; index < marks.length; index++)
        spareRuns.overlay(
          runs,
          marks.from[index]! - row.from,
          Math.min(marks.to[index]! - row.from, text.length),
          marks.value[index]!
        )
      swapRuns()
    }
    this.#placeLabels(row, to)
    this.#fit(row)
    this.painter.paint(row, runs)
    if (row.isDomDrawn && !row.isInPage) {
      // The place of a row in the page depends on those before it.
      const live = this.#live
      let next = live.indexOf(row) + 1
      while (next < live.length && !live[next]!.isInPage) next++
      this.container.insertBefore(row.element, live[next]?.element ?? null)
      row.isInPage = true
    }
  }

  #placeLabels(row: Row, to: number): void {
    row.clearLabels()
    const isFolded = row.endsLine && !!this.options.hiddenBelow?.(row.line)
    if (!this.labels.length && !isFolded) return
    let labels: Label[] | undefined
    let offsets: number[] | undefined
    for (let which = 0; which < this.labels.length; which++) {
      const set = this.labels[which]!
      marks.clear()
      set.collect(row.from, to, marks)
      for (let index = 0; index < marks.length; index++) {
        const at = marks.from[index]!
        // At a wrap, the row below shows the label.
        if (at < row.from || (at >= to && !row.endsLine)) continue
        // Those of one set are in order already.
        labels ??= []
        offsets ??= []
        let place = offsets.length
        for (; place > 0 && offsets[place - 1]! > at - row.from; place--) {
          offsets[place] = offsets[place - 1]!
          labels[place] = labels[place - 1]!
        }
        offsets[place] = at - row.from
        labels[place] = set.labels[marks.value[index]!]!
      }
    }
    if (isFolded) {
      ;(offsets ??= []).push(row.text.length)
      ;(labels ??= []).push(FOLD_LABEL)
    }
    if (!labels || !offsets) return
    row.labels = labels
    row.labelOffsets = offsets
    row.prepared = 0
    // Runs are split at labels, so that the DOM can put them in between.
    spareRuns.reset()
    let label = 0
    let start = 0
    let flag = 0
    for (let index = 0; index < runs.length; index++) {
      const role = runRole(runs.data[index]!)
      const end = runEnd(runs.data[index]!)
      for (; label < offsets.length && offsets[label]! < end; label++) {
        const offset = offsets[label]!
        if (offset > start) spareRuns.push((start = offset), role | flag)
        flag = AFTER_LABEL
      }
      spareRuns.push((start = end), role | flag)
      flag = 0
    }
    // A label at the very end has an empty run.
    if (label < offsets.length) spareRuns.push(start, AFTER_LABEL)
    const under = runs
    runs = spareRuns
    spareRuns = under
  }
}

function isBefore(plan: RowPlan, index: number, row: Row): boolean {
  const line = plan.lines[index]!
  return line < row.line || (line === row.line && plan.segments[index]! < row.segment)
}
