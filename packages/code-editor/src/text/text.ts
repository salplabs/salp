import {
  composeFlow,
  scanNothing,
  stateAfter,
  UNCHANGED,
  type Flow,
  type FlowScanner
} from './flow'

/** Characters per loaded chunk. Newline offsets inside a chunk fit 16 bits. */
export const CHUNK_SIZE = 32_768
/** Neighbouring leaves are merged up to this size, so typing does not fragment the tree. */
const MERGE_SIZE = 1024

/** Immutable characters shared by every leaf cut from them. */
interface Chunk {
  readonly text: string
  /** Offsets of the newlines in `text`. */
  readonly breaks: Uint16Array
}

interface Leaf {
  readonly height: 0
  readonly length: number
  readonly breaks: number
  readonly flow: Flow
  readonly chunk: Chunk
  readonly from: number
}

interface Branch {
  readonly height: number
  readonly length: number
  readonly breaks: number
  readonly flow: Flow
  readonly left: Tree
  readonly right: Tree
}

type Tree = Leaf | Branch
type MaybeTree = Tree | null

const isLeaf = (tree: Tree): tree is Leaf => tree.height === 0

function createChunk(text: string): Chunk {
  let count = 0
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++
  const breaks = new Uint16Array(count)
  for (let at = text.indexOf('\n'), index = 0; at !== -1; at = text.indexOf('\n', at + 1))
    breaks[index++] = at
  return { text, breaks }
}

/** Number of newlines in `chunk` before `offset`. */
function breaksBefore(chunk: Chunk, offset: number): number {
  let low = 0
  let high = chunk.breaks.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (chunk.breaks[middle]! < offset) low = middle + 1
    else high = middle
  }
  return low
}

function cutLeaf(chunk: Chunk, from: number, length: number, scan: FlowScanner): Leaf {
  return {
    height: 0,
    length,
    breaks: breaksBefore(chunk, from + length) - breaksBefore(chunk, from),
    flow: scan === scanNothing ? UNCHANGED : scan(chunk.text.slice(from, from + length)),
    chunk,
    from
  }
}

function branch(left: Tree, right: Tree): Branch {
  return {
    height: Math.max(left.height, right.height) + 1,
    length: left.length + right.length,
    breaks: left.breaks + right.breaks,
    flow: composeFlow(left.flow, right.flow),
    left,
    right
  }
}

/** Joins trees whose heights differ by at most two, restoring the AVL balance. */
function balance(left: Tree, right: Tree): Tree {
  if (left.height > right.height + 1) {
    const { left: outer, right: inner } = left as Branch
    if (outer.height >= inner.height) return branch(outer, branch(inner, right))
    const { left: a, right: b } = inner as Branch
    return branch(branch(outer, a), branch(b, right))
  }
  if (right.height > left.height + 1) {
    const { left: inner, right: outer } = right as Branch
    if (outer.height >= inner.height) return branch(branch(left, inner), outer)
    const { left: a, right: b } = inner as Branch
    return branch(branch(left, a), branch(b, outer))
  }
  return branch(left, right)
}

/** Concatenates two trees in time proportional to their height difference. */
function join(left: MaybeTree, right: MaybeTree): MaybeTree {
  if (!left) return right
  if (!right) return left
  return joinTrees(left, right)
}

function joinTrees(left: Tree, right: Tree): Tree {
  if (left.height > right.height + 1) {
    const parent = left as Branch
    return balance(parent.left, joinTrees(parent.right, right))
  }
  if (right.height > left.height + 1) {
    const parent = right as Branch
    return balance(joinTrees(left, parent.left), parent.right)
  }
  return branch(left, right)
}

function split(tree: MaybeTree, at: number, scan: FlowScanner): [MaybeTree, MaybeTree] {
  if (!tree || at <= 0) return [null, tree]
  if (at >= tree.length) return [tree, null]
  if (isLeaf(tree))
    return [
      cutLeaf(tree.chunk, tree.from, at, scan),
      cutLeaf(tree.chunk, tree.from + at, tree.length - at, scan)
    ]
  if (at === tree.left.length) return [tree.left, tree.right]
  if (at < tree.left.length) {
    const [before, after] = split(tree.left, at, scan)
    return [before, join(after, tree.right)]
  }
  const [before, after] = split(tree.right, at - tree.left.length, scan)
  return [join(tree.left, before), after]
}

function edgeLeaf(tree: Tree, side: 'left' | 'right'): Leaf {
  while (!isLeaf(tree)) tree = tree[side]
  return tree
}

const leafText = (leaf: Leaf) => leaf.chunk.text.slice(leaf.from, leaf.from + leaf.length)

/** Joins trees and merges the two leaves that meet when both are small. */
function joinMerging(left: MaybeTree, right: MaybeTree, scan: FlowScanner): MaybeTree {
  if (!left || !right) return left ?? right
  const last = edgeLeaf(left, 'right')
  const first = edgeLeaf(right, 'left')
  if (last.length + first.length > MERGE_SIZE) return joinTrees(left, right)
  const text = leafText(last) + leafText(first)
  const merged = cutLeaf(createChunk(text), 0, text.length, scan)
  const [before] = split(left, left.length - last.length, scan)
  const [, after] = split(right, first.length, scan)
  return join(join(before, merged), after)
}

/** Reads characters without intermediate objects. Most reads stay inside one leaf. */
function sliceTree(tree: Tree, from: number, to: number): string {
  while (!isLeaf(tree)) {
    const { length } = tree.left
    if (to <= length) tree = tree.left
    else if (from >= length) {
      from -= length
      to -= length
      tree = tree.right
    } else return sliceTree(tree.left, from, length) + sliceTree(tree.right, 0, to - length)
  }
  return tree.chunk.text.slice(tree.from + from, tree.from + to)
}

/**
 * Edits inside one small leaf by copying only the path to it. This is what typing does after its
 * first character. Returns null when the edit needs the tree to change shape.
 */
function editLeaf(
  tree: Tree,
  from: number,
  to: number,
  insert: string,
  scan: FlowScanner
): Tree | null {
  if (isLeaf(tree)) {
    const length = tree.length - (to - from) + insert.length
    if (tree.length > MERGE_SIZE || length > MERGE_SIZE || length === 0) return null
    const { text } = tree.chunk
    const edited =
      text.slice(tree.from, tree.from + from) +
      insert +
      text.slice(tree.from + to, tree.from + tree.length)
    return cutLeaf(createChunk(edited), 0, length, scan)
  }
  const { left, right } = tree
  if (to <= left.length) {
    const edited = editLeaf(left, from, to, insert, scan)
    if (edited) return branch(edited, right)
    // At a boundary, the leaf on the other side can take the text as well.
    if (from < left.length) return null
  }
  if (from < left.length) return null
  const edited = editLeaf(right, from - left.length, to - left.length, insert, scan)
  return edited && branch(left, edited)
}

function buildTree(leaves: readonly Tree[], from: number, to: number): MaybeTree {
  if (from === to) return null
  if (to - from === 1) return leaves[from]!
  const middle = (from + to) >> 1
  return branch(buildTree(leaves, from, middle)!, buildTree(leaves, middle, to)!)
}

function treeOf(text: string, scan: FlowScanner): MaybeTree {
  const leaves: Leaf[] = []
  for (let from = 0; from < text.length; from += CHUNK_SIZE) {
    const chunk = createChunk(text.slice(from, from + CHUNK_SIZE))
    leaves.push(cutLeaf(chunk, 0, chunk.text.length, scan))
  }
  return buildTree(leaves, 0, leaves.length)
}

function rescanTree(tree: Tree, scan: FlowScanner): Tree {
  return isLeaf(tree)
    ? cutLeaf(tree.chunk, tree.from, tree.length, scan)
    : branch(rescanTree(tree.left, scan), rescanTree(tree.right, scan))
}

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

  /** The whole text. Fails in browsers whose strings cannot hold it; prefer {@link chunks}. */
  toString(): string {
    return this.slice(0, this.length)
  }

  private checkRange(from: number, to: number): void {
    if (!(from >= 0 && from <= to && to <= this.length))
      throw new RangeError(`Range ${from}–${to} is outside a text of length ${this.length}`)
  }
}
