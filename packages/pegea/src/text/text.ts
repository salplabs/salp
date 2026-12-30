import { closerAfter, depthAt, openerBefore, readBrackets } from './brackets'
import { noLexer, type Lexer } from './lexer'
import { stateInLeaf } from './reading'
import {
  breaksBefore,
  CHUNK_SIZE,
  editLeaf,
  isLeaf,
  joinMerging,
  MERGE_SIZE,
  rescanTree,
  sliceTree,
  split,
  stateBehind,
  treeOf,
  type MaybeTree,
  type Tree
} from './tree'

export { CHUNK_SIZE }

export interface Line {
  /** Zero-based line number. */
  readonly number: number
  readonly from: number
  /** End of the line, before its newline. */
  readonly to: number
}

// Separate opens and comparisons can receive identical strings without
// sharing a document. Keep no strong reference to the source or its lexer.
let recent: WeakRef<Text> | undefined

/**
 * An immutable text of any size. Edits share all untouched chunks with the text they came from,
 * and every operation takes time logarithmic in the size of the text, plus the characters it
 * returns. Lines end with `\n`.
 */
export class Text {
  readonly #empty: Text
  // Only the original snapshot owns this reference. Neither edits nor the
  // shared empty text keep the full input alive through it.
  #source?: string

  private constructor(
    private readonly root: MaybeTree,
    private readonly lexer: Lexer,
    empty?: Text
  ) {
    this.#empty = empty ?? this
  }

  static of(text: string, lexer: Lexer = noLexer): Text {
    const large = text.length > CHUNK_SIZE
    const known = large ? recent?.deref() : undefined
    const same = known?.lexer === lexer && known.length === text.length
    if (same && known.#source === text) return known
    const empty = new Text(null, lexer)
    if (!text) return empty
    // Unrelated loads also have equal sizes. Prefer fresh line-aligned
    // chunks (including deduplication) if neither edge looks familiar.
    const reuse =
      same &&
      (text.startsWith(known.#source!.slice(0, 512)) || text.endsWith(known.#source!.slice(-512)))
    const root = reuse ? rescanTree(known.root!, lexer, text) : treeOf(text, lexer)
    const result = new Text(root, lexer, empty)
    if (large) {
      result.#source = text
      recent = new WeakRef(result)
    }
    return result
  }

  get length(): number {
    return this.root?.length ?? 0
  }

  /** Number of lines; an empty text has one. */
  get lines(): number {
    return (this.root?.breaks ?? 0) + 1
  }

  /** A text that this one can take in cheaply, because the same lexer built it. */
  create(text: string): Text {
    return text ? new Text(treeOf(text, this.lexer), this.lexer, this.#empty) : this.#empty
  }

  /** The same text for another lexer, sharing the characters. */
  rescan(lexer: Lexer): Text {
    if (lexer === this.lexer) return this
    const empty = new Text(null, lexer)
    return this.root ? new Text(rescanTree(this.root, lexer), lexer, empty) : empty
  }

  replace(from: number, to: number, insert: Text): Text {
    this.#checkRange(from, to)
    insert = insert.rescan(this.lexer)
    if (this.root && insert.length < MERGE_SIZE) {
      const edited = editLeaf(this.root, from, to, insert.root, this.lexer)
      if (edited) return new Text(edited, this.lexer, this.#empty)
    }
    const [before, rest] = split(this.root, from, this.lexer)
    const [, after] = split(rest, to - from, this.lexer)
    return new Text(
      joinMerging(joinMerging(before, insert.root, this.lexer), after, this.lexer),
      this.lexer,
      this.#empty
    )
  }

  append(insert: Text): Text {
    return this.replace(this.length, this.length, insert)
  }

  /** The text between two positions, sharing its chunks. */
  cut(from: number, to: number): Text {
    this.#checkRange(from, to)
    // Copying a few characters is cheaper than cutting the tree.
    if (to - from <= MERGE_SIZE) return this.create(this.slice(from, to))
    const [, rest] = split(this.root, from, this.lexer)
    return new Text(split(rest, to - from, this.lexer)[0], this.lexer, this.#empty)
  }

  /** Visit contiguous runs in document order without joining the text after edits. */
  forEachPiece(visit: (piece: string, offset: number) => void): void {
    if (this.#source !== undefined) return visit(this.#source, 0)
    function walk(tree: Tree, offset: number): void {
      if (isLeaf(tree)) visit(tree.chunk.text.slice(tree.from, tree.from + tree.length), offset)
      else {
        walk(tree.left, offset)
        walk(tree.right, offset + tree.left.length)
      }
    }
    if (this.root) walk(this.root, 0)
  }

  slice(from: number, to: number): string {
    this.#checkRange(from, to)
    if (this.#source !== undefined) return this.#source.slice(from, to)
    return this.root && from < to ? sliceTree(this.root, from, to) : ''
  }

  /**
   * Common prefix or suffix of two ranges. Stay within both leaves so
   * comparing misaligned chunks never joins or flattens their strings.
   * Positions are the start for a prefix and the exclusive end for a suffix.
   */
  common(left: number, other: Text | string, right: number, length: number, backwards = false) {
    const delta = backwards ? -length : 0
    this.#checkRange(left + delta, left + delta + length)
    if (right + delta < 0 || right + delta + length > other.length) throw new RangeError()
    let same = 0
    while (same < length) {
      let x = this.root!
      let y = typeof other === 'string' ? null : other.root!
      let a = left + (backwards ? -same : same)
      let b = right + (backwards ? -same : same)
      // Descent stops at a shared subtree, even when the edit shifted it.
      while (x !== y || a !== b) {
        if (!isLeaf(x) && (!y || x.height >= y.height)) {
          if (a - +backwards < x.left.length) x = x.left
          else {
            a -= x.left.length
            x = x.right
          }
        } else if (y && !isLeaf(y)) {
          if (b - +backwards < y.left.length) y = y.left
          else {
            b -= y.left.length
            y = y.right
          }
        } else break
      }
      const n = Math.min(
        length - same,
        backwards ? a : x.length - a,
        y ? (backwards ? b : y.length - b) : Infinity
      )
      if (isLeaf(x) && (!y || isLeaf(y)) && (x !== y || a !== b)) {
        const start = x.from + a - (backwards ? n : 0)
        const at = (y ? y.from : 0) + b - (backwards ? n : 0)
        const l = x.chunk.text.slice(start, start + n)
        const r = (y ? y.chunk.text : (other as string)).slice(at, at + n)
        if (l !== r) {
          let i = backwards ? n - 1 : 0
          while (l.charCodeAt(i) === r.charCodeAt(i)) i += backwards ? -1 : 1
          return same + (backwards ? n - 1 - i : i)
        }
      }
      same += n
    }
    return same
  }

  /** The characters between two positions, in pieces of at most {@link CHUNK_SIZE}. */
  *chunks(from = 0, to = this.length): Generator<string> {
    this.#checkRange(from, to)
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
    this.#checkRange(position, position)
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
    this.#checkRange(position, position)
    let tree = this.root
    let state = 0
    while (tree) {
      if (position >= tree.length) return stateBehind(tree, state, this.lexer)
      if (position === 0) return state
      if (isLeaf(tree)) return stateInLeaf(tree, position, state, this.lexer)
      if (position < tree.left.length) tree = tree.left
      else {
        state = stateBehind(tree.left, state, this.lexer)
        position -= tree.left.length
        tree = tree.right
      }
    }
    return state
  }

  /**
   * Reads the brackets before a position, of up to `pieces` parts of the text that are not known
   * yet. Once this returned true, asking for the depth there does not hold up a frame.
   */
  readBrackets(pieces: number, to = this.length): boolean {
    return !this.root || readBrackets(this.root, to, this.lexer, pieces)
  }

  /** How many brackets are open at a position. Negative after more closing than opening ones. */
  depthAt(position: number): number {
    this.#checkRange(position, position)
    return this.root ? depthAt(this.root, position, this.lexer) : 0
  }

  /** The last bracket before a position that is still open there, or -1. */
  openerBefore(position: number): number {
    this.#checkRange(position, position)
    return this.root ? openerBefore(this.root, position, this.lexer) : -1
  }

  /**
   * The first bracket at or after a position that closes what is open there, or -1. Without `end`,
   * that can be the whole rest of the text to read.
   */
  closerAfter(position: number, end = this.length): number {
    this.#checkRange(position, end)
    return this.root ? closerAfter(this.root, position, end, this.lexer) : -1
  }

  /** The whole text. Fails in browsers whose strings cannot hold it; prefer {@link chunks}. */
  toString(): string {
    return this.slice(0, this.length)
  }

  #checkRange(from: number, to: number): void {
    if (!(from >= 0 && from <= to && to <= this.length))
      throw new RangeError(`Range ${from}–${to} is outside a text of length ${this.length}`)
  }
}
