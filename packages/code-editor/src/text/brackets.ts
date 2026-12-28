import { stateAfter } from './flow'
import { CHUNK_SIZE, isLeaf, type Leaf, type Tree } from './tree'

/**
 * Finds the brackets between two offsets, where the lexer starts in `state`, but not those in
 * strings and comments. Writes how far each is from the start to `found`, times two, plus one for
 * those that close. Returns their number.
 */
export type BracketFinder = (
  text: string,
  from: number,
  to: number,
  state: number,
  found: Uint16Array
) => number

/**
 * What the brackets of a piece of text add up to. With these numbers, whole branches of the text
 * tree can be skipped when looking for the other end of a pair.
 */
export interface BracketSum {
  /** The lexer state that the text was read in. */
  readonly state: number
  /** How much deeper the text ends than it starts. */
  readonly rise: number
  /** The least depth in it, at most 0. */
  readonly lowest: number
}

/** The brackets of a leaf. */
interface Reading {
  leaf: Leaf | undefined
  state: number
  count: number
  readonly found: Uint16Array
}

const createReading = (): Reading => ({
  leaf: undefined,
  state: 0,
  count: 0,
  found: new Uint16Array(CHUNK_SIZE)
})

/** The two leaves that were read last, because typing asks about its own and the one above. */
let recent = createReading()
let older = createReading()

function readLeaf(leaf: Leaf, state: number, find: BracketFinder): Reading {
  if (recent.leaf === leaf && recent.state === state) return recent
  const reading = older
  older = recent
  recent = reading
  if (reading.leaf !== leaf || reading.state !== state) {
    reading.leaf = leaf
    reading.state = state
    const { chunk, from, length } = leaf
    reading.count = find(chunk.text, from, from + length, state, reading.found)
  }
  return reading
}

/** How many leaves may still be read. A new file is read bit by bit, so it never holds up a frame. */
let budget = 0

/** Returns undefined if the budget is used up. What was read until then stays known. */
function sumOf(tree: Tree, state: number, find: BracketFinder): BracketSum | undefined {
  if (tree.brackets?.state === state) return tree.brackets
  let rise = 0
  let lowest = 0
  if (isLeaf(tree)) {
    if (budget-- <= 0) return undefined
    const { count, found } = readLeaf(tree, state, find)
    for (let index = 0; index < count; index++) {
      rise += found[index]! & 1 ? -1 : 1
      if (rise < lowest) lowest = rise
    }
  } else {
    const left = sumOf(tree.left, state, find)
    const right = left && sumOf(tree.right, stateAfter(tree.left.flow, state), find)
    if (!right) return undefined
    rise = left.rise + right.rise
    lowest = Math.min(left.lowest, left.rise + right.lowest)
  }
  return (tree.brackets = { state, rise, lowest })
}

/** Reads the brackets of up to `leaves` pieces of the text. Returns whether all are known. */
export function readBrackets(tree: Tree | null, find: BracketFinder, leaves: number): boolean {
  budget = leaves
  return !tree || !!sumOf(tree, 0, find)
}

/** The following questions are only answered for trees whose brackets are all known. */
export function depthAt(tree: Tree, position: number, find: BracketFinder): number {
  let state = 0
  let depth = 0
  while (!isLeaf(tree)) {
    if (position < tree.left.length) tree = tree.left
    else {
      position -= tree.left.length
      depth += tree.left.brackets!.rise
      state = stateAfter(tree.left.flow, state)
      tree = tree.right
    }
  }
  const { count, found } = readLeaf(tree, state, find)
  for (let index = 0; index < count && found[index]! >> 1 < position; index++)
    depth += found[index]! & 1 ? -1 : 1
  return depth
}

/** Depth relative to where a search started. */
let depth = 0

/** The last bracket before a position that is still open there, or -1. */
export function openerBefore(tree: Tree, position: number, find: BracketFinder): number {
  depth = 0
  return searchBack(tree, 0, position, 0, find)
}

function searchBack(
  tree: Tree,
  start: number,
  before: number,
  state: number,
  find: BracketFinder
): number {
  if (before <= start) return -1
  if (before >= start + tree.length) {
    const { rise, lowest } = tree.brackets!
    // Going back, the text rises by as much as it does after its lowest point.
    if (depth + rise - lowest < 1) {
      depth += rise
      return -1
    }
  }
  if (isLeaf(tree)) {
    const { count, found } = readLeaf(tree, state, find)
    for (let index = count - 1; index >= 0; index--) {
      const at = start + (found[index]! >> 1)
      if (at >= before) continue
      depth += found[index]! & 1 ? -1 : 1
      if (depth > 0) return at
    }
    return -1
  }
  const middle = start + tree.left.length
  const inRight = searchBack(tree.right, middle, before, stateAfter(tree.left.flow, state), find)
  return inRight < 0 ? searchBack(tree.left, start, before, state, find) : inRight
}

/** The first bracket at or after a position that closes what is open there, or -1. */
export function closerAfter(tree: Tree, position: number, find: BracketFinder): number {
  depth = 0
  return searchOn(tree, 0, position, 0, find)
}

function searchOn(
  tree: Tree,
  start: number,
  from: number,
  state: number,
  find: BracketFinder
): number {
  if (from >= start + tree.length) return -1
  if (from <= start && depth + tree.brackets!.lowest >= 0) {
    depth += tree.brackets!.rise
    return -1
  }
  if (isLeaf(tree)) {
    const { count, found } = readLeaf(tree, state, find)
    for (let index = 0; index < count; index++) {
      const at = start + (found[index]! >> 1)
      if (at < from) continue
      depth += found[index]! & 1 ? -1 : 1
      if (depth < 0) return at
    }
    return -1
  }
  const inLeft = searchOn(tree.left, start, from, state, find)
  return inLeft < 0
    ? searchOn(tree.right, start + tree.left.length, from, stateAfter(tree.left.flow, state), find)
    : inLeft
}
