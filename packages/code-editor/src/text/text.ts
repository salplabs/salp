import { closerAfter, depthAt, openerBefore, readBrackets, type BracketFinder } from './brackets'
import { scanNothing, stateAfter, type FlowScanner } from './flow'
import {
  breaksBefore,
  editLeaf,
  isLeaf,
  joinMerging,
  MERGE_SIZE,
  rescanTree,
  sliceTree,
  split,
  treeOf,
  type MaybeTree,
  type Tree
} from './tree'

export { CHUNK_SIZE } from './tree'

export interface Line {
  /** Zero-based line number. */
  readonly number: number
  readonly from: number
  /** End of the line, before its newline. */
  readonly to: number
}

/**
 * An immutable text of any size. Edits share all untouched chunks with the text they came from,
 * and every operation takes time logarithmic in the size of the text, plus the characters it
 * returns. Lines end with `\n`.
 */
export class Text {
  private readonly empty: Text

  private constructor(
    private readonly root: MaybeTree,
    private readonly scan: FlowScanner,
    empty?: Text
  ) {
    this.empty = empty ?? this
  }

  static of(text: string, scan: FlowScanner = scanNothing): Text {
    const empty = new Text(null, scan)
    return text ? new Text(treeOf(text, scan), scan, empty) : empty
  }

  get length(): number {
    return this.root?.length ?? 0
  }

  /** Number of lines; an empty text has one. */
  get lines(): number {
    return (this.root?.breaks ?? 0) + 1
  }

  /** A text that this one can take in cheaply, because the same scanner built it. */
  create(text: string): Text {
    return text ? new Text(treeOf(text, this.scan), this.scan, this.empty) : this.empty
  }

  /** The same text for another lexer, sharing the characters. */
  rescan(scan: FlowScanner): Text {
    if (scan === this.scan) return this
    const empty = new Text(null, scan)
    return this.root ? new Text(rescanTree(this.root, scan), scan, empty) : empty
  }

  replace(from: number, to: number, insert: Text): Text {
    this.checkRange(from, to)
    insert = insert.rescan(this.scan)
    if (this.root && insert.length < MERGE_SIZE) {
      const text = insert.root ? sliceTree(insert.root, 0, insert.length) : ''
      const edited = editLeaf(this.root, from, to, text, this.scan)
      if (edited) return new Text(edited, this.scan, this.empty)
    }
    const [before, rest] = split(this.root, from, this.scan)
    const [, after] = split(rest, to - from, this.scan)
    return new Text(
      joinMerging(joinMerging(before, insert.root, this.scan), after, this.scan),
      this.scan,
      this.empty
    )
  }

  append(insert: Text): Text {
    return this.replace(this.length, this.length, insert)
  }

  /** The text between two positions, sharing its chunks. */
  cut(from: number, to: number): Text {
    this.checkRange(from, to)
    // Copying a few characters is cheaper than cutting the tree.
    if (to - from <= MERGE_SIZE) return this.create(this.slice(from, to))
    const [, rest] = split(this.root, from, this.scan)
    return new Text(split(rest, to - from, this.scan)[0], this.scan, this.empty)
  }

  slice(from: number, to: number): string {
    this.checkRange(from, to)
    return this.root && from < to ? sliceTree(this.root, from, to) : ''
  }

  /** The characters between two positions, in pieces of at most {@link CHUNK_SIZE}. */
  *chunks(from = 0, to = this.length): Generator<string> {
    this.checkRange(from, to)
    if (!this.root || from === to) return
    const pending: { tree: Tree; start: number }[] = [{ tree: this.root, start: 0 }]
    for (let next = pending.pop(); next; next = pending.pop()) {
      const { tree, start } = next
      if (start >= to || start + tree.length <= from) continue
      if (isLeaf(tree)) {
        const { chunk } = tree
        yield chunk.text.slice(
          tree.from + Math.max(0, from - start),
          tree.from + Math.min(tree.length, to - start)
        )
      } else {
        pending.push({ tree: tree.right, start: start + tree.left.length })
        pending.push({ tree: tree.left, start })
      }
    }
  }

  /** The number of the line that contains `position`. */
  lineAt(position: number): number {
    this.checkRange(position, position)
    let tree = this.root
    let line = 0
    while (tree) {
      if (isLeaf(tree)) {
        const { chunk, from } = tree
        return line + breaksBefore(chunk, from + position) - breaksBefore(chunk, from)
      }
      if (position < tree.left.length) tree = tree.left
      else {
        position -= tree.left.length
        line += tree.left.breaks
        tree = tree.right
      }
    }
    return line
  }

  lineStart(number: number): number {
    if (number < 0 || number >= this.lines) throw new RangeError(`No line ${number}`)
    if (number === 0) return 0
    // The line starts after its preceding newline, which is newline `index` of the tree.
    let index = number - 1
    let start = 0
    let tree = this.root!
    while (!isLeaf(tree)) {
      if (index < tree.left.breaks) tree = tree.left
      else {
        index -= tree.left.breaks
        start += tree.left.length
        tree = tree.right
      }
    }
    const { chunk, from } = tree
    return start + chunk.breaks[breaksBefore(chunk, from) + index]! - from + 1
  }

  /** End of a line, before its newline. */
  lineEnd(number: number): number {
    return number + 1 < this.lines ? this.lineStart(number + 1) - 1 : this.length
  }

  line(number: number): Line {
    return { number, from: this.lineStart(number), to: this.lineEnd(number) }
  }

  /** The state of the language's lexer at `position`, starting the text in state 0. */
  stateAt(position: number): number {
    this.checkRange(position, position)
    let tree = this.root
    let state = 0
    while (tree) {
      if (position >= tree.length) return stateAfter(tree.flow, state)
      if (position === 0) return state
      if (isLeaf(tree))
        return stateAfter(this.scan(tree.chunk.text.slice(tree.from, tree.from + position)), state)
      if (position < tree.left.length) tree = tree.left
      else {
        state = stateAfter(tree.left.flow, state)
        position -= tree.left.length
        tree = tree.right
      }
    }
    return state
  }

  /**
   * Reads the brackets of up to `pieces` parts of the text that are not known yet. The questions
   * below need all of them, so ask only once this returned true.
   */
  readBrackets(find: BracketFinder, pieces: number): boolean {
    return readBrackets(this.root, find, pieces)
  }

  /** How many brackets are open at a position. Negative after more closing than opening ones. */
  depthAt(position: number, find: BracketFinder): number {
    this.checkRange(position, position)
    return this.root ? depthAt(this.root, position, find) : 0
  }

  /** The last bracket before a position that is still open there, or -1. */
  openerBefore(position: number, find: BracketFinder): number {
    this.checkRange(position, position)
    return this.root ? openerBefore(this.root, position, find) : -1
  }

  /** The first bracket at or after a position that closes what is open there, or -1. */
  closerAfter(position: number, find: BracketFinder): number {
    this.checkRange(position, position)
    return this.root ? closerAfter(this.root, position, find) : -1
  }

  /** The whole text. Fails in browsers whose strings cannot hold it; prefer {@link chunks}. */
  toString(): string {
    return this.slice(0, this.length)
  }

  private checkRange(from: number, to: number): void {
    if (!(from >= 0 && from <= to && to <= this.length))
      throw new RangeError(`Range ${from}–${to} is outside a text of length ${this.length}`)
  }
}
