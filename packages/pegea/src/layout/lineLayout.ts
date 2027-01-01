import { empty } from '../buffers'
import type { Update } from '../model/document'

/** Something of its own height above or below a line, such as a comment. */
export interface Block {
  line: number
  readonly isAbove: boolean
  height: number
}

/** Numbers per entry: its line, where the line starts, and what makes it different. */
const FIELDS = 7
const LINE = 0
const TOP = 1
/** Rows that the line wraps to. */
const ROWS = 2
/** Key of the hidden lines. Their count lives with their contents. */
const FOLD = 3
/** Height of the blocks above and below it. */
const ABOVE = 4
const BELOW = 5
const FIXED = 6

/** What a folded line hides: entries that are relative to it, and their height. */
interface Hidden {
  readonly hidden: number
  readonly entries: Int32Array
  readonly height: number
}

/**
 * Where each line is vertically. Only lines that differ from the others are stored: those that
 * wrap, hide the lines below them, or have blocks. The rest is arithmetic, whatever the file size.
 *
 * The entries are in one array, sorted by line, with a gap where the last edit was. Those behind
 * the gap count from the end of the document, so an edit does not have to touch any of them.
 */
export class LineLayout {
  private data = empty
  #count = 0
  /** Index of the first entry behind the gap. */
  #gap = 0
  readonly #folds = new Map<number, Hidden>()
  #lastFold = 0
  /** Sorted by line. */
  blocks: readonly Block[] = []
  /** Height of all lines together. */
  height: number
  /** Changes whenever a line gets another height. */
  version = 0
  /** Changes whenever lines come back that a fold had hidden. */
  unfolded = 0

  constructor(
    public lineHeight: number,
    public lineCount: number
  ) {
    this.height = lineHeight * lineCount
  }

  /** Starts over for another text, without folds and blocks. */
  open(lineCount: number): void {
    this.#count = this.#gap = 0
    this.#folds.clear()
    this.blocks = []
    this.lineCount = lineCount
    this.height = this.lineHeight * lineCount
    this.version++
  }

  /** Parent before children, independent of wrapping, block sizes and gap position. */
  foldedLines(): Int32Array {
    const pairs = new Int32Array(this.#folds.size * 2)
    if (!pairs.length) return pairs
    const keys: number[] = []
    const add = (line: number, key: number) => {
      if (!key) return
      pairs[keys.length * 2] = line
      pairs[keys.length * 2 + 1] = this.#folds.get(key)!.hidden
      keys.push(key)
    }
    for (let i = 0; i < this.#count; i++) {
      add(this.#get(i, LINE), this.#get(i, FOLD))
    }
    for (let i = 0; i < keys.length; i++) {
      const { entries } = this.#folds.get(keys[i]!)!
      for (let j = 0; j < entries.length; j += FIELDS) {
        add(pairs[i * 2]! + entries[j]!, entries[j + FOLD]!)
      }
    }
    return pairs
  }

  restoreFolds(pairs: Int32Array): void {
    for (let at = pairs.length - 2; at >= 0; at -= 2) this.fold(pairs[at]!, pairs[at + 1]!)
  }

  /** Starts over with another font, or another width for the lines. Folds stay. */
  reset(lineHeight: number): void {
    const folded = this.foldedLines()
    const { blocks } = this
    this.lineHeight = lineHeight
    this.open(this.lineCount)
    this.setBlocks(blocks)
    this.refreshFixed?.(0, this.lineCount)
    this.restoreFolds(folded)
  }

  setRows(line: number, rows: number): void {
    this.#set(line, ROWS, rows)
  }

  rowsOf(line: number): number {
    return this.#valueOf(line, ROWS)
  }

  /** Fixed-height blocks share the gap buffer with wraps and folds. Only a
   * changed height moves the gap. A reset or unfold asks for just that range. */
  refreshFixed?: (from: number, to: number) => void
  setFixedHeight(line: number, height: number) {
    this.#set(line, FIXED, height)
  }
  fixedBlocks(from: number, to: number, lines: Int32Array, height?: number) {
    // When revalidating, keep current heights for surviving lines, including zero.
    if (!this.#count && lines.length && height) {
      // Initial placement in one pass, no binary searches or interim gap moves.
      if (this.data.length < lines.length * FIELDS)
        this.data = new Int32Array((lines.length + 16) * FIELDS)
      else this.data.fill(0, 0, lines.length * FIELDS)
      for (let k = 0; k < lines.length; k++) {
        const at = k * FIELDS
        this.data[at] = lines[k]!
        this.data[at + TOP] = lines[k]! * this.lineHeight + k * height
        this.data[at + ROWS] = 1
        this.data[at + FIXED] = height
      }
      this.#count = this.#gap = lines.length
      this.height += height * lines.length
      this.version++
      return
    }
    let i = this.#indexOf(from),
      j = 0
    while (i < this.#count || j < lines.length) {
      const old = i < this.#count ? this.#get(i, LINE) : to
      const next = lines[j] ?? to
      const line = Math.min(old, next)
      if (line >= to) break
      const amount = next === line ? height : 0
      if (next === line) j++
      if (amount === undefined) {
        if (old === line) i++
      } else if (old !== line || this.#get(i, FIXED) !== amount) {
        this.#set(line, FIXED, amount)
        i = this.#indexOf(line + 1)
      } else i++
    }
  }

  /** Replaces all blocks. They have to be sorted by line. */
  setBlocks(blocks: readonly Block[]): void {
    for (const { line, isAbove } of this.blocks) this.#set(line, isAbove ? ABOVE : BELOW, 0)
    this.blocks = blocks
    for (const block of blocks) this.#place(block)
  }

  resizeBlock(block: Block, height: number): void {
    const added = height - block.height
    block.height = height
    this.#place(block, added)
  }

  /** Index of the first block at or after a line. */
  blockFrom(line: number): number {
    const { blocks } = this
    let low = 0
    let high = blocks.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (blocks[middle]!.line < line) low = middle + 1
      else high = middle
    }
    return low
  }

  /** Hides a number of lines below a line. */
  fold(line: number, hidden: number): void {
    if (this.isHidden(line)) return
    this.unfold(line)
    let next = Math.min(line + 1 + hidden, this.lineCount)
    const first = this.#indexOf(line + 1)
    // The last hidden line may hide more lines itself.
    const inner = this.#indexOf(next) - 1
    if (inner >= first) next = Math.max(next, this.#lineBelow(inner))
    hidden = next - line - 1
    if (hidden <= 0) return
    // Blocks can come and go while they are hidden, so the entries are kept without them.
    const { blocks } = this
    for (let at = this.blockFrom(line + 1); at < blocks.length && blocks[at]!.line < next; at++)
      this.#set(blocks[at]!.line, blocks[at]!.isAbove ? ABOVE : BELOW, 0)
    const last = this.#indexOf(next)
    const top = this.outerTopOf(line + 1)
    const height = this.outerTopOf(next) - top
    // Put the entire interval on the absolute side of the gap. A single
    // slice owns the hidden rows, even when the interval crossed the gap.
    this.#moveGap(last)
    const entries = this.data.slice(first * FIELDS, last * FIELDS)
    for (let at = 0; at < entries.length; at += FIELDS) {
      entries[at + LINE]! -= line
      entries[at + TOP]! -= top
    }
    this.#gap = first
    this.#count -= last - first
    this.height -= height
    this.#set(line, FOLD, ++this.#lastFold)
    this.#folds.set(this.#lastFold, { entries, height, hidden })
  }

  /** Shows the lines again that a line hides. */
  unfold(line: number): void {
    const key = this.#valueOf(line, FOLD)
    if (!key) return
    const { entries, height } = this.#folds.get(key)!
    const next = line + 1 + this.hiddenBelow(line)
    this.#folds.delete(key)
    this.unfolded++
    this.#set(line, FOLD, 0)
    const top = this.outerTopOf(line + 1)
    const index = this.#indexOf(line + 1)
    const added = entries.length / FIELDS
    this.#moveGap(index)
    this.#reserve(added)
    this.data.set(entries, index * FIELDS)
    for (let at = index * FIELDS; at < (index + added) * FIELDS; at += FIELDS) {
      this.data[at + LINE]! += line
      this.data[at + TOP]! += top
    }
    this.#gap += added
    this.#count += added
    this.height += height
    this.version++
    this.refreshFixed?.(line + 1, next)
    const { blocks } = this
    for (let at = this.blockFrom(line + 1); at < blocks.length && blocks[at]!.line < next; at++)
      this.#place(blocks[at]!)
  }

  /** How many lines are hidden below a line that is folded itself. */
  hiddenBelow(line: number): number {
    return this.#folds.size ? (this.#folds.get(this.#valueOf(line, FOLD))?.hidden ?? 0) : 0
  }

  /** Shows a line by opening every fold that hides it. */
  reveal(line: number): void {
    while (this.isHidden(line)) this.unfold(this.visibleLine(line))
  }

  get isFolded(): boolean {
    return this.#folds.size > 0
  }

  unfoldAll(): void {
    for (let index = 0; index < this.#count; index++)
      if (this.#get(index, FOLD)) this.unfold(this.#get(index--, LINE))
  }

  /** Moves everything along with the lines of the text. Returns where `line` is after that. */
  apply({ before, changes }: Update, line = 0): number {
    let moved = line
    for (let index = changes.length - 1; index >= 0; index--) {
      const { from, to, insert } = changes[index]!
      const inserted = insert.lines - 1
      if (from === to && !inserted && !this.#folds.size) continue
      const first = before.lineAt(from)
      const last = from === to ? first : before.lineAt(to)
      const isSplit = inserted > 0 || last > first
      if (this.#folds.size) this.#openAround(first, last, isSplit)
      if (!isSplit) continue
      const top = this.outerTopOf(first + 1)
      const bottom = this.outerTopOf(last + 1)
      const next = this.#indexOf(last + 1)
      // From here on, all entries below count from the end.
      this.#moveGap(this.#indexOf(first + 1))
      this.#count -= next - this.#gap
      const added = inserted - (last - first)
      if (first < line) moved += added
      this.lineCount += added
      this.height += inserted * this.lineHeight - (bottom - top)
      this.version++
      const { blocks } = this
      for (let at = this.blockFrom(first + 1); at < blocks.length; at++) {
        const block = blocks[at]!
        if (block.line > last) block.line += added
        else {
          block.line = first
          this.#place(block)
        }
      }
    }
    return Math.max(0, moved)
  }

  /** Where the text of a line starts. A hidden line is where the line is that hides it. */
  topOf(line: number): number {
    const index = this.#entryBefore(line)
    if (index < 0) return line * this.lineHeight
    const next = this.#lineBelow(index)
    return line < next
      ? this.#get(index, TOP) + this.#get(index, ABOVE) + this.#get(index, FIXED)
      : this.#bottomOf(index) + (line - next) * this.lineHeight
  }

  /** Where the space of a line starts, which includes the blocks above it. */
  outerTopOf(line: number): number {
    return this.topOf(line) - this.#valueOf(line, ABOVE) - this.#valueOf(line, FIXED)
  }

  /** The visible line at a vertical position. */
  lineAt(y: number): number {
    const index = this.#lastUpTo(TOP, y)
    let line = Math.floor(y / this.lineHeight)
    if (index >= 0) {
      const bottom = this.#bottomOf(index)
      if (y < bottom) return this.#get(index, LINE)
      line = this.#lineBelow(index) + Math.floor((y - bottom) / this.lineHeight)
    }
    return line < this.lineCount ? Math.max(0, line) : this.visibleLine(this.lineCount - 1)
  }

  isHidden(line: number): boolean {
    return this.visibleLine(line) !== line
  }

  /** The line itself, or the one that hides it. */
  visibleLine(line: number): number {
    if (!this.#folds.size) return line
    const index = this.#entryBefore(line)
    return index >= 0 && line < this.#lineBelow(index) ? this.#get(index, LINE) : line
  }

  /** The visible line that is a number of visible lines away, or -1 or `lineCount` beyond them. */
  moveBy(line: number, lines: number): number {
    if (this.#folds.size) {
      for (; lines > 0 && line < this.lineCount; lines--) line += 1 + this.hiddenBelow(line)
      for (; lines < 0 && line >= 0; lines++) line = line ? this.visibleLine(line - 1) : -1
    }
    return Math.max(-1, Math.min(line + lines, this.lineCount))
  }

  /** Opens folds that hide part of an edit, and those of lines that it splits or joins. */
  #openAround(first: number, last: number, isSplit: boolean): void {
    this.reveal(first)
    if (!isSplit) return
    this.unfold(first)
    for (let index = this.#indexOf(first + 1); index < this.#count; index++) {
      const line = this.#get(index, LINE)
      if (line > last) return
      if (this.#get(index, FOLD)) {
        this.unfold(line)
        // Without its fold, the line may no longer need an entry.
        index--
      }
    }
  }

  #place({ line, isAbove, height }: Block, added = height): void {
    const field = isAbove ? ABOVE : BELOW
    if (!this.isHidden(line)) this.#set(line, field, this.#valueOf(line, field) + added)
  }

  #valueOf(line: number, field: number): number {
    const index = this.#entryBefore(line)
    return index >= 0 && this.#get(index, LINE) === line
      ? this.#get(index, field)
      : Number(field === ROWS)
  }

  #set(line: number, field: number, value: number): void {
    const index = this.#indexOf(line)
    const isKnown = index < this.#count && this.#get(index, LINE) === line
    const old = isKnown ? this.#get(index, field) : Number(field === ROWS)
    if (value === old || (!isKnown && this.isHidden(line))) return
    if (isKnown) this.#moveGap(index + 1)
    else {
      const top = this.outerTopOf(line)
      this.#moveGap(index)
      this.#reserve(1)
      this.data.fill(0, index * FIELDS, (index + 1) * FIELDS)
      this.data[index * FIELDS + LINE] = line
      this.data[index * FIELDS + TOP] = top
      this.data[index * FIELDS + ROWS] = 1
      this.#gap++
      this.#count++
    }
    const at = index * FIELDS
    const data = this.data
    data[at + field] = value
    if (field === ROWS) this.height += (value - old) * this.lineHeight
    else if (field >= ABOVE) this.height += value - old
    this.version++
    const isDefault =
      isKnown &&
      data[at + ROWS] === 1 &&
      !(data[at + FOLD]! | data[at + ABOVE]! | data[at + BELOW]! | data[at + FIXED]!)
    if (isDefault) {
      this.#gap--
      this.#count--
    }
  }

  #offsetOf(index: number): number {
    return index < this.#gap ? index * FIELDS : this.data.length - (this.#count - index) * FIELDS
  }

  #get(index: number, field: number): number {
    const value = this.data[this.#offsetOf(index) + field]!
    if (index < this.#gap || field > TOP) return value
    return (field === LINE ? this.lineCount : this.height) - value
  }

  /** The next visible line below that of an entry, and where its space starts. */
  #lineBelow(index: number): number {
    return (
      this.#get(index, LINE) +
      1 +
      (this.#folds.size ? (this.#folds.get(this.#get(index, FOLD))?.hidden ?? 0) : 0)
    )
  }

  #bottomOf(index: number): number {
    return (
      this.#get(index, TOP) +
      this.#get(index, ABOVE) +
      this.#get(index, FIXED) +
      this.#get(index, ROWS) * this.lineHeight +
      this.#get(index, BELOW)
    )
  }

  /** The last entry whose line or top is at most `value`, or -1. */
  #lastUpTo(field: number, value: number): number {
    let low = 0
    let high = this.#count
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.#get(middle, field) <= value) low = middle + 1
      else high = middle
    }
    return low - 1
  }

  /** Index of the first entry at or after a line. */
  #indexOf(line: number): number {
    return this.#lastUpTo(LINE, line - 1) + 1
  }

  /** The last entry at or before a line, or -1. */
  #entryBefore(line: number): number {
    return this.#lastUpTo(LINE, line)
  }

  #reserve(added: number): void {
    const data = this.data
    const count = this.#count
    const gap = this.#gap
    if ((count + added) * FIELDS <= data.length) return
    const behind = (count - gap) * FIELDS
    this.data = new Int32Array((count + added) * 2 * FIELDS)
    this.data.set(data.subarray(0, gap * FIELDS))
    this.data.set(data.subarray(data.length - behind), this.data.length - behind)
  }

  #moveGap(to: number): void {
    const data = this.data
    const gap = this.#gap
    if (to === gap) return
    const isDown = to > gap
    const size = Math.abs(to - gap) * FIELDS
    const source = this.#offsetOf(Math.min(to, gap))
    this.#gap = to
    const target = isDown ? gap * FIELDS : this.#offsetOf(to)
    data.copyWithin(target, source, source + size)
    for (let at = target; at < target + size; at += FIELDS) {
      data[at + LINE] = this.lineCount - data[at + LINE]!
      data[at + TOP] = this.height - data[at + TOP]!
    }
  }
}
