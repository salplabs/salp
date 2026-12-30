import { composeFlow, stateAfter, UNCHANGED, type Flow } from './flow'
import type { Lexer } from './lexer'
import { stateInLeaf, type ChunkIndex } from './reading'

/** Characters per loaded chunk. Newline offsets inside a chunk fit 16 bits. */
export const CHUNK_SIZE = 32_768
/** Neighbouring leaves are merged up to this size, so typing does not fragment the tree. */
export const MERGE_SIZE = 1024

/** Immutable characters shared by every leaf cut from them. */
export interface Chunk {
  readonly text: string
  /** Offsets of the newlines in `text`. */
  readonly breaks: Uint16Array
  /** Made when the chunk is first read. */
  index: ChunkIndex | undefined
}

export interface Leaf {
  readonly height: 0
  readonly length: number
  readonly breaks: number
  readonly flow: Flow
  /** For lexers without `scan`: the last state this was read in, and the state after it. */
  entered: number
  leaves: number
  readonly chunk: Chunk
  readonly from: number
  /** The state that the brackets were last added up for. See `brackets.ts`. */
  summed: number
  /** How much deeper the text ends than it starts. */
  rise: number
  /** The least depth in it, at most 0. */
  lowest: number
}

export interface Branch {
  readonly height: number
  readonly length: number
  readonly breaks: number
  readonly flow: Flow
  /** For lexers without `scan`: the last state this was read in, and the state after it. */
  entered: number
  leaves: number
  readonly left: Tree
  readonly right: Tree
  summed: number
  rise: number
  lowest: number
}

export type Tree = Leaf | Branch
export type MaybeTree = Tree | null

export const isLeaf = (tree: Tree): tree is Leaf => tree.height === 0

export const none: Uint16Array = new Uint16Array(0)
// Holds the newlines of any chunk. A weak reference lets neighbouring chunks and repeated opens
// share it within a job without keeping it alive across collections.
let shared: WeakRef<Uint16Array> | undefined

export function lineScratch(): Uint16Array {
  let scratch = shared?.deref()
  if (!scratch) shared = new WeakRef((scratch = new Uint16Array(CHUNK_SIZE)))
  return scratch
}

function newlineOffsets(text: string, previous = none): Uint16Array {
  let at = text.indexOf('\n')
  if (at < 0) return none
  const found = lineScratch()
  let count = 0
  // Neighbouring line-aligned chunks with records of a fixed width often have the same table, even
  // when the text differs.
  let same = true
  for (; at >= 0; at = text.indexOf('\n', at + 1)) {
    same &&= at === previous[count]
    found[count++] = at
  }
  return same && count === previous.length ? previous : found.slice(0, count)
}

/** Number of newlines in `chunk` before `offset`. */
export function breaksBefore(chunk: Chunk, offset: number): number {
  if (offset === chunk.text.length) return chunk.breaks.length
  let low = 0
  let high = chunk.breaks.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (chunk.breaks[middle]! < offset) low = middle + 1
    else high = middle
  }
  return low
}

/** Reads the text for its flow unless that is known already, and not negative. */
export function cutLeaf(chunk: Chunk, from: number, length: number, lexer: Lexer, flow = -1): Leaf {
  if (flow < 0) flow = lexer.scan?.(chunk.text.slice(from, from + length)) ?? UNCHANGED
  return {
    height: 0,
    length,
    breaks: breaksBefore(chunk, from + length) - breaksBefore(chunk, from),
    flow,
    chunk,
    from,
    entered: -1,
    leaves: -1,
    summed: -1,
    rise: 0,
    lowest: 0
  }
}

/** A leaf with a chunk of its own. */
export const createLeaf = (text: string, breaks: Uint16Array, lexer: Lexer, flow?: Flow): Leaf =>
  cutLeaf({ text, breaks, index: undefined }, 0, text.length, lexer, flow)

/** `old` may be any branch. If its parts move the lexer the same way, so does it. */
function branch(left: Tree, right: Tree, old?: Branch): Branch {
  return {
    height: Math.max(left.height, right.height) + 1,
    length: left.length + right.length,
    breaks: left.breaks + right.breaks,
    flow:
      old?.left.flow === left.flow && old.right.flow === right.flow
        ? old.flow
        : composeFlow(left.flow, right.flow),
    left,
    right,
    entered: -1,
    leaves: -1,
    summed: -1,
    rise: 0,
    lowest: 0
  }
}

/** Joins trees whose heights differ by at most two, restoring the AVL balance. */
function balance(left: Tree, right: Tree): Tree {
  if (left.height > right.height + 1) {
    const { left: outer, right: inner } = left as Branch
    if (outer.height >= inner.height) return branch(outer, branch(inner, right))
    return branch(branch(outer, (inner as Branch).left), branch((inner as Branch).right, right))
  }
  if (right.height > left.height + 1) {
    const { left: inner, right: outer } = right as Branch
    if (outer.height >= inner.height) return branch(branch(left, inner), outer)
    return branch(branch(left, (inner as Branch).left), branch((inner as Branch).right, outer))
  }
  return branch(left, right)
}

/** Concatenates two trees in time proportional to their height difference. */
export function join(left: MaybeTree, right: MaybeTree, old?: Branch): MaybeTree {
  if (!left) return right
  if (!right) return left
  if (left.height > right.height + 1) {
    const parent = left as Branch
    return balance(parent.left, join(parent.right, right)!)
  }
  if (right.height > left.height + 1) {
    const parent = right as Branch
    return balance(join(left, parent.left)!, parent.right)
  }
  return branch(left, right, old)
}

/** Reads characters without intermediate objects. Most reads stay inside one leaf. */
export function sliceTree(tree: Tree, from: number, to: number): string {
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

/** Joins neighbours. They can be of any height, but those of equal height need no balancing. */
export function buildTree(parts: readonly Tree[], from: number, to: number): MaybeTree {
  if (to - from < 2) return parts[from] ?? null
  const middle = (from + to) >> 1
  return join(buildTree(parts, from, middle), buildTree(parts, middle, to))
}

export function treeOf(text: string, lexer: Lexer): MaybeTree {
  if (text.length <= CHUNK_SIZE) return text ? createLeaf(text, newlineOffsets(text), lexer) : null
  const leaves: Leaf[] = []
  let previous: Leaf | undefined
  for (let from = 0; from < text.length;) {
    // Prefer a line boundary. This also aligns repeated records so they can
    // share both indexes and the lexer transition. Never search an unbounded line.
    let to = from + CHUNK_SIZE
    if (to < text.length) {
      const end = text.slice(to - 512, to).lastIndexOf('\n')
      if (end >= 0) to += end - 511
    }
    const part = text.slice(from, to)
    // Each occurrence needs its own bracket sums: it can enter in a different state.
    previous =
      previous?.chunk.text === part
        ? { ...previous }
        : createLeaf(part, newlineOffsets(part, previous?.chunk.breaks), lexer)
    leaves.push(previous)
    from += part.length
  }
  return buildTree(leaves, 0, leaves.length)
}

/** Reads the same characters with another lexer. */
export function rescanTree(tree: Tree, lexer: Lexer): Tree {
  return isLeaf(tree)
    ? cutLeaf(tree.chunk, tree.from, tree.length, lexer)
    : branch(rescanTree(tree.left, lexer), rescanTree(tree.right, lexer))
}

/** Where the leaf starts that {@link leafOfLine} found, and how many newlines are before it. */
export let leafStart = 0
export let linesBefore = 0

/** The leaf with the newline that a line starts behind, or the first one. */
export function leafOfLine(tree: Tree, line: number): Leaf {
  let start = 0
  let before = 0
  while (!isLeaf(tree)) {
    const { left } = tree
    if (line - before <= left.breaks) tree = left
    else {
      before += left.breaks
      start += left.length
      tree = tree.right
    }
  }
  leafStart = start
  linesBefore = before
  return tree
}

/** The state of the lexer after a tree that starts in `state`. */
export function stateBehind(tree: Tree, state: number, lexer: Lexer): number {
  if (lexer.scan) return stateAfter(tree.flow, state)
  if (tree.entered === state) return tree.leaves
  const after = isLeaf(tree)
    ? stateInLeaf(tree, tree.length, state, lexer)
    : stateBehind(tree.right, stateBehind(tree.left, state, lexer), lexer)
  tree.entered = state
  tree.leaves = after
  return after
}
