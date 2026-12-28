import type { Lexer } from './lexer'
import { endOfPiece, list, lowest, readPiece, rise, sumPiece } from './reading'
import { isLeaf, stateBehind, type Leaf, type Tree } from './tree'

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

/** How many leaves may still be read. A new file is read bit by bit, so it never holds up a frame. */
let budget = 0

/** Returns undefined if the budget is used up. What was read until then stays known. */
function sumOf(tree: Tree, state: number, lexer: Lexer): BracketSum | undefined {
  if (tree.brackets?.state === state) return tree.brackets
  if (isLeaf(tree)) {
    if (budget-- <= 0) return undefined
    return (tree.brackets = sumOfLeaf(tree, state, lexer))
  }
  const left = sumOf(tree.left, state, lexer)
  const right = left && sumOf(tree.right, stateBehind(tree.left, state, lexer), lexer)
  if (!right) return undefined
  return (tree.brackets = {
    state,
    rise: left.rise + right.rise,
    lowest: Math.min(left.lowest, left.rise + right.lowest)
  })
}

function sumOfLeaf(leaf: Leaf, state: number, lexer: Lexer): BracketSum {
  let total = 0
  let least = 0
  let inside = state
  for (let at = 0; at < leaf.length;) {
    const to = endOfPiece(leaf, at, leaf.length)
    inside = sumPiece(leaf, at, to, inside, lexer)
    least = Math.min(least, total + lowest)
    total += rise
    at = to
  }
  return { state, rise: total, lowest: least }
}

/** Reads the brackets of up to `leaves` pieces of the text. Returns whether all are known. */
export function readBrackets(tree: Tree | null, lexer: Lexer, leaves: number): boolean {
  budget = leaves
  return !tree || !!sumOf(tree, 0, lexer)
}

/** The following questions are only answered for trees whose brackets are all known. */
export function depthAt(tree: Tree, position: number, lexer: Lexer): number {
  let state = 0
  let depth = 0
  while (!isLeaf(tree)) {
    if (position < tree.left.length) tree = tree.left
    else {
      position -= tree.left.length
      depth += tree.left.brackets!.rise
      state = stateBehind(tree.left, state, lexer)
      tree = tree.right
    }
  }
  for (let at = 0; at < position;) {
    const to = endOfPiece(tree, at, position)
    state = sumPiece(tree, at, to, state, lexer)
    depth += rise
    at = to
  }
  return depth
}

/** Depth relative to where a search started. */
let depth = 0

/** The last bracket before a position that is still open there, or -1. */
export function openerBefore(tree: Tree, position: number, lexer: Lexer): number {
  depth = 0
  return searchBack(tree, 0, position, 0, lexer)
}

function searchBack(
  tree: Tree,
  start: number,
  before: number,
  state: number,
  lexer: Lexer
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
    const at = searchBackInLeaf(tree, 0, Math.min(tree.length, before - start), state, lexer)
    return at < 0 ? -1 : start + at
  }
  const middle = start + tree.left.length
  const inRight = searchBack(
    tree.right,
    middle,
    before,
    stateBehind(tree.left, state, lexer),
    lexer
  )
  return inRight < 0 ? searchBack(tree.left, start, before, state, lexer) : inRight
}

/** Its pieces have to be entered from the left, and are looked at on the way back. */
function searchBackInLeaf(
  leaf: Leaf,
  from: number,
  end: number,
  state: number,
  lexer: Lexer
): number {
  if (from >= end) return -1
  const to = endOfPiece(leaf, from, end)
  const after = sumPiece(leaf, from, to, state, lexer)
  const pieceRise = rise
  const pieceLowest = lowest
  const inRest = searchBackInLeaf(leaf, to, end, after, lexer)
  if (inRest >= 0) return inRest
  if (depth + pieceRise - pieceLowest < 1) {
    depth += pieceRise
    return -1
  }
  readPiece(leaf, from, to, state, lexer)
  const { data, count } = list
  for (let index = count - 1; index >= 0; index--) {
    depth += data[index]! & 1 ? -1 : 1
    if (depth > 0) return from + (data[index]! >> 1)
  }
  return -1
}

/** The first bracket at or after a position that closes what is open there, or -1. */
export function closerAfter(tree: Tree, position: number, lexer: Lexer): number {
  depth = 0
  return searchOn(tree, 0, position, 0, lexer)
}

function searchOn(tree: Tree, start: number, from: number, state: number, lexer: Lexer): number {
  if (from >= start + tree.length) return -1
  if (from <= start && depth + tree.brackets!.lowest >= 0) {
    depth += tree.brackets!.rise
    return -1
  }
  if (isLeaf(tree)) {
    const at = searchOnInLeaf(tree, Math.max(0, from - start), state, lexer)
    return at < 0 ? -1 : start + at
  }
  const inLeft = searchOn(tree.left, start, from, state, lexer)
  return inLeft < 0
    ? searchOn(
        tree.right,
        start + tree.left.length,
        from,
        stateBehind(tree.left, state, lexer),
        lexer
      )
    : inLeft
}

function searchOnInLeaf(leaf: Leaf, from: number, state: number, lexer: Lexer): number {
  for (let at = 0; at < leaf.length;) {
    const to = endOfPiece(leaf, at, leaf.length)
    const after = sumPiece(leaf, at, to, state, lexer)
    if (to > from) {
      if (at >= from && depth + lowest >= 0) depth += rise
      else {
        readPiece(leaf, at, to, state, lexer)
        const { data, count } = list
        for (let index = 0; index < count; index++) {
          const place = at + (data[index]! >> 1)
          if (place < from) continue
          depth += data[index]! & 1 ? -1 : 1
          if (depth < 0) return place
        }
      }
    }
    state = after
    at = to
  }
  return -1
}
