import type { Update } from '../model/editorModel'

/** Something of its own height above or below a line, such as a comment. */
export interface Block {
  line: number
  readonly isAbove: boolean
  height: number
}

/** Numbers sorted by line, for lines that differ from the others. */
class LineTable {
  lines = new Int32Array(16)
  values = new Int32Array(16)
  length = 0

  /** Index of the first entry at or after a line. */
  find(line: number): number {
    let low = 0
    let high = this.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.lines[middle]! < line) low = middle + 1
      else high = middle
    }
    return low
  }

  get(line: number): number {
    const index = this.find(line)
    return index < this.length && this.lines[index] === line ? this.values[index]! : 0
  }

  /** Returns whether anything changed. A value of 0 removes the line. */
  set(line: number, value: number): boolean {
    const index = this.find(line)
    const isKnown = index < this.length && this.lines[index] === line
    if (isKnown ? this.values[index] === value : !value) return false
    if (isKnown && value) this.values[index] = value
    else if (isKnown) {
      this.lines.copyWithin(index, index + 1, this.length)
      this.values.copyWithin(index, index + 1, this.length)
      this.length--
    } else {
      if (this.length === this.lines.length) {
        const { lines, values } = this
        this.lines = new Int32Array(this.length * 2)
        this.values = new Int32Array(this.length * 2)
        this.lines.set(lines)
        this.values.set(values)
      }
      this.lines.copyWithin(index + 1, index, this.length)
      this.values.copyWithin(index + 1, index, this.length)
      this.lines[index] = line
      this.values[index] = value
      this.length++
    }
    return true
  }
}

/**
 * Where each line is vertically. Most lines have the same height, so only the others are stored:
 * wrapped lines, lines that hide the ones below them, and lines with blocks. Everything else is
 * arithmetic, so a file of any size costs nothing here.
 */
export class LineLayout {
  /** Number of rows of each wrapped line. */
  private readonly wraps = new LineTable()
  /** Number of lines that each folded line hides below it. */
  private readonly folds = new LineTable()
  private blocks: Block[] = []

  /** The lines above combined, without those that are hidden. Rebuilt when they change. */
  private lines = new Int32Array(16)
  /** By entry: where the line starts, where its text does, and where the next visible line does. */
  private tops = new Float64Array(16)
  private textTops = new Float64Array(16)
  private ends = new Float64Array(16)
  /** By entry: the next visible line. */
  private following = new Int32Array(16)
  private count = 0
  private isOutdated = false
  /** Changes with every line that got another height. */
  version = 0

  constructor(
    public lineHeight: number,
    public lineCount: number
  ) {}

  /** Height of all lines together. */
  get height(): number {
    return this.topOf(this.lineCount)
  }

  resize(lineHeight: number, lineCount: number): void {
    if (lineHeight !== this.lineHeight) this.changed()
    this.lineHeight = lineHeight
    this.lineCount = lineCount
  }

  setRows(line: number, rows: number): void {
    if (this.wraps.set(line, rows > 1 ? rows : 0)) this.changed()
  }

  rowsOf(line: number): number {
    return this.wraps.length ? this.wraps.get(line) || 1 : 1
  }

  /** Forgets how lines wrap, because the space for them changed. */
  clearRows(): void {
    if (!this.wraps.length) return
    this.wraps.length = 0
    this.changed()
  }

  /** Hides a number of lines below a line, or shows them again. */
  fold(line: number, hidden: number): void {
    if (this.folds.set(line, hidden)) this.changed()
  }

  /** How many lines are hidden below a line that is folded itself. */
  hiddenBelow(line: number): number {
    return this.folds.length ? this.folds.get(line) : 0
  }

  get isFolded(): boolean {
    return this.folds.length > 0
  }

  unfoldAll(): void {
    if (!this.folds.length) return
    this.folds.length = 0
    this.changed()
  }

  /** Shows a line by opening every fold that hides it. */
  reveal(line: number): void {
    const { folds } = this
    for (let index = folds.find(line) - 1; index >= 0; index--)
      if (folds.lines[index]! + folds.values[index]! >= line) this.fold(folds.lines[index]!, 0)
  }

  /** The blocks have to be sorted by line. Call this again after the height of one changed. */
  setBlocks(blocks: Block[]): void {
    if (!blocks.length && !this.blocks.length) return
    this.blocks = blocks
    this.changed()
  }

  /** Moves everything along with the lines of the text. */
  apply({ before, changes }: Update): void {
    for (let index = changes.length - 1; index >= 0; index--) {
      const { from, to, insert } = changes[index]!
      if (!this.wraps.length && !this.folds.length && !this.blocks.length) break
      const first = before.lineAt(from)
      const last = from === to ? first : before.lineAt(to)
      const added = insert.lines - 1 - (last - first)
      if (last === first && !added) continue
      this.moveWraps(first, last, added)
      this.moveFolds(first, last, added)
      for (const block of this.blocks)
        if (block.line > last) block.line += added
        else if (block.line > first) block.line = first
      this.changed()
    }
  }

  /** Where the text of a line starts. A hidden line is where the line is that hides it. */
  topOf(line: number): number {
    if (this.isOutdated) this.rebuild()
    const index = this.entryBefore(line)
    if (index < 0) return line * this.lineHeight
    if (this.lines[index] === line || line < this.following[index]!) return this.textTops[index]!
    return this.ends[index]! + (line - this.following[index]!) * this.lineHeight
  }

  /** Where the space of a line starts, which includes the blocks above it. */
  outerTopOf(line: number): number {
    if (this.isOutdated) this.rebuild()
    const index = this.entryBefore(line)
    return index >= 0 && this.lines[index] === line ? this.tops[index]! : this.topOf(line)
  }

  /** The visible line at a vertical position. */
  lineAt(y: number): number {
    if (this.isOutdated) this.rebuild()
    let low = 0
    let high = this.count
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.tops[middle]! <= y) low = middle + 1
      else high = middle
    }
    const index = low - 1
    let line: number
    if (index < 0) line = Math.floor(y / this.lineHeight)
    else if (y < this.ends[index]!) return this.lines[index]!
    else line = this.following[index]! + Math.floor((y - this.ends[index]!) / this.lineHeight)
    return Math.max(0, Math.min(line, this.lastVisible))
  }

  isHidden(line: number): boolean {
    return this.visibleLine(line) !== line
  }

  /** The line itself, or the one that hides it. */
  visibleLine(line: number): number {
    if (!this.folds.length) return line
    if (this.isOutdated) this.rebuild()
    const index = this.entryBefore(line)
    return index >= 0 && line < this.following[index]! ? this.lines[index]! : line
  }

  nextLine(line: number): number {
    if (!this.folds.length) return line + 1
    if (this.isOutdated) this.rebuild()
    const index = this.entryBefore(line)
    return index >= 0 && line < this.following[index]! ? this.following[index]! : line + 1
  }

  /** The visible line that is a number of visible lines away, or -1 or `lineCount` beyond them. */
  moveBy(line: number, lines: number): number {
    if (!this.folds.length) return Math.max(-1, Math.min(line + lines, this.lineCount))
    for (; lines > 0 && line < this.lineCount; lines--) line = this.nextLine(line)
    for (; lines < 0 && line >= 0; lines++) line = line ? this.visibleLine(line - 1) : -1
    return Math.min(line, this.lineCount)
  }

  private get lastVisible(): number {
    return this.visibleLine(this.lineCount - 1)
  }

  /** The last entry at or before a line, or -1. */
  private entryBefore(line: number): number {
    const { lines, count } = this
    if (!count || lines[0]! > line) return -1
    let low = 1
    let high = count
    while (low < high) {
      const middle = (low + high) >> 1
      if (lines[middle]! <= line) low = middle + 1
      else high = middle
    }
    return low - 1
  }

  private changed(): void {
    this.isOutdated = true
    this.version++
  }

  private moveWraps(first: number, last: number, added: number): void {
    const { lines, values, length } = this.wraps
    let kept = this.wraps.find(first)
    for (let index = kept; index < length; index++) {
      const line = lines[index]!
      // The first line is measured again, but keeps its height until then.
      if (line > first && line <= last) continue
      lines[kept] = line > last ? line + added : line
      values[kept++] = values[index]!
    }
    this.wraps.length = kept
  }

  private moveFolds(first: number, last: number, added: number): void {
    const { lines, values, length } = this.folds
    let kept = 0
    for (let index = 0; index < length; index++) {
      let line = lines[index]!
      let hidden = values[index]!
      if (line > last) line += added
      else if (line >= first) {
        // Splitting or joining the folded line itself opens it.
        continue
      } else if (line + hidden >= first) {
        // An edit across the end of a fold opens it. One inside of it changes what it hides.
        if (line + hidden < last || hidden + added <= 0) continue
        hidden += added
      }
      lines[kept] = line
      values[kept++] = hidden
    }
    this.folds.length = kept
  }

  private rebuild(): void {
    this.isOutdated = false
    const { wraps, folds, blocks, lineHeight } = this
    const most = wraps.length + folds.length + blocks.length
    if (most > this.lines.length) {
      const size = most * 2
      this.lines = new Int32Array(size)
      this.following = new Int32Array(size)
      this.tops = new Float64Array(size)
      this.textTops = new Float64Array(size)
      this.ends = new Float64Array(size)
    }
    let wrap = 0
    let fold = 0
    let block = 0
    let count = 0
    /** The next visible line after the last entry, and where it starts. */
    let next = 0
    let y = 0
    while (true) {
      while (wrap < wraps.length && wraps.lines[wrap]! < next) wrap++
      while (fold < folds.length && folds.lines[fold]! < next) fold++
      while (block < blocks.length && blocks[block]!.line < next) block++
      const line = Math.min(
        wrap < wraps.length ? wraps.lines[wrap]! : Infinity,
        fold < folds.length ? folds.lines[fold]! : Infinity,
        block < blocks.length ? blocks[block]!.line : Infinity
      )
      if (line === Infinity) break
      y += (line - next) * lineHeight
      let above = 0
      let below = 0
      for (; block < blocks.length && blocks[block]!.line === line; block++)
        if (blocks[block]!.isAbove) above += blocks[block]!.height
        else below += blocks[block]!.height
      const rows = wrap < wraps.length && wraps.lines[wrap] === line ? wraps.values[wrap]! : 1
      const hidden = fold < folds.length && folds.lines[fold] === line ? folds.values[fold]! : 0
      this.lines[count] = line
      this.tops[count] = y
      this.textTops[count] = y + above
      y += above + rows * lineHeight + below
      this.ends[count] = y
      next = this.following[count++] = line + hidden + 1
    }
    this.count = count
  }
}
