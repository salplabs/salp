import { composeFlow, stateAfter, UNCHANGED, type Flow } from './flow'
import type { Lexer } from './lexer'
import { stateInLeaf, type ChunkIndex } from './reading'

/** Characters per loaded chunk. Newline offsets inside a chunk fit 16 bits. */
export const CHUNK_SIZE = 32_768
/** Neighbouring leaves are merged up to this size, so typing does not fragment the tree. */
export const MERGE_SIZE = 1024

/** Immutable characters shared by every leaf cut from them. */
interface Chunk {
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

const none = new Uint16Array(0)
// Small edits always fit. A weak reference lets neighbouring chunks and repeated opens
// share the large scratch within a job without keeping it alive across collections.
const small = new Uint16Array(MERGE_SIZE)
let large: WeakRef<Uint16Array> | undefined

function createChunk(text: string, previous: Uint16Array = none): Chunk {
  return { text, breaks: newlineOffsets(text, previous), index: undefined }
}

function newlineOffsets(text: string, previous: Uint16Array): Uint16Array {
  let at = text.indexOf('\n')
  if (at < 0) return none
  // Check neighbouring line-aligned chunks as we scan. With fixed-width
  // records the entire break table often matches, even when the text differs.
  let count = 0
  while (at === previous[count]) {
    count++
    at = text.indexOf('\n', at + 1)
  }
  if (at < 0) return count === previous.length ? previous : previous.slice(0, count)
  // Even if every remaining character is a newline, a short tail fits in the small buffer.
  let found = count + text.length - at <= MERGE_SIZE ? small : large?.deref()
  if (!found) {
    found = new Uint16Array(CHUNK_SIZE)
    large = new WeakRef(found)
  }
  if (count) found.set(previous.subarray(0, count))
  for (; at !== -1; at = text.indexOf('\n', at + 1)) found[count++] = at
  return found.slice(0, count)
}

/** Number of newlines in `chunk` before `offset`. */
export function breaksBefore(chunk: Chunk, offset: number): number {
  if (!offset) return 0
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

function cutLeaf(
  chunk: Chunk,
  from: number,
  length: number,
  lexer: Lexer,
  flow = lexer.scan ? lexer.scan(chunk.text.slice(from, from + length)) : UNCHANGED
): Leaf {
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

function branch(left: Tree, right: Tree): Branch {
  return {
    height: Math.max(left.height, right.height) + 1,
    length: left.length + right.length,
    breaks: left.breaks + right.breaks,
    flow: composeFlow(left.flow, right.flow),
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

export function split(tree: MaybeTree, at: number, lexer: Lexer): [MaybeTree, MaybeTree] {
  if (!tree || at <= 0) return [null, tree]
  if (at >= tree.length) return [tree, null]
  if (isLeaf(tree))
    return [
      cutLeaf(tree.chunk, tree.from, at, lexer),
      cutLeaf(tree.chunk, tree.from + at, tree.length - at, lexer)
    ]
  if (at === tree.left.length) return [tree.left, tree.right]
  if (at < tree.left.length) {
    const [before, after] = split(tree.left, at, lexer)
    return [before, join(after, tree.right)]
  }
  const [before, after] = split(tree.right, at - tree.left.length, lexer)
  return [join(tree.left, before), after]
}

function edgeLeaf(tree: Tree, side: 'left' | 'right'): Leaf {
  while (!isLeaf(tree)) tree = tree[side]
  return tree
}

export const leafText = (leaf: Leaf) => leaf.chunk.text.slice(leaf.from, leaf.from + leaf.length)

/** Joins trees and merges the two leaves that meet when both are small. */
export function joinMerging(left: MaybeTree, right: MaybeTree, lexer: Lexer): MaybeTree {
  if (!left || !right) return left ?? right
  const last = edgeLeaf(left, 'right')
  const first = edgeLeaf(right, 'left')
  if (last.length + first.length > MERGE_SIZE) return joinTrees(left, right)
  const text = leafText(last) + leafText(first)
  const merged = cutLeaf(createChunk(text), 0, text.length, lexer)
  const [before] = split(left, left.length - last.length, lexer)
  const [, after] = split(right, first.length, lexer)
  return join(join(before, merged), after)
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

/**
 * Edits inside one small leaf by copying only the path to it. This is what typing does after its
 * first character. Returns null when the edit needs the tree to change shape.
 */
export function editLeaf(
  tree: Tree,
  from: number,
  to: number,
  insert: MaybeTree,
  lexer: Lexer
): Tree | null {
  if (isLeaf(tree)) {
    const length = tree.length - (to - from) + (insert?.length ?? 0)
    if (tree.length > MERGE_SIZE || length > MERGE_SIZE || length === 0) return null
    const { text } = tree.chunk
    const edited =
      text.slice(tree.from, tree.from + from) +
      (insert ? sliceTree(insert, 0, insert.length) : '') +
      text.slice(tree.from + to, tree.from + tree.length)
    // Typing extends the small leaf just before the caret. Both flows are
    // already known, and a pair of single-line fragments needs no break scan.
    const chunk =
      tree.breaks || insert?.breaks
        ? createChunk(edited)
        : { text: edited, breaks: none, index: undefined }
    return cutLeaf(
      chunk,
      0,
      length,
      lexer,
      from === tree.length && insert ? composeFlow(tree.flow, insert.flow) : undefined
    )
  }
  const { left, right } = tree
  if (to <= left.length) {
    const edited = editLeaf(left, from, to, insert, lexer)
    if (edited) return branch(edited, right)
    // At a boundary, the leaf on the other side can take the text as well.
    if (from < left.length) return null
  }
  if (from < left.length) return null
  const edited = editLeaf(right, from - left.length, to - left.length, insert, lexer)
  return edited && branch(left, edited)
}

function buildTree(leaves: readonly Tree[], from: number, to: number): MaybeTree {
  if (from === to) return null
  if (to - from === 1) return leaves[from]!
  const middle = (from + to) >> 1
  return branch(buildTree(leaves, from, middle)!, buildTree(leaves, middle, to)!)
}

export function treeOf(text: string, lexer: Lexer): MaybeTree {
  if (text.length <= CHUNK_SIZE)
    return text ? cutLeaf(createChunk(text), 0, text.length, lexer) : null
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
        : cutLeaf(createChunk(part, previous?.chunk.breaks), 0, part.length, lexer)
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
