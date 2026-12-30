import type { Lexer } from './lexer'
import { endOfPiece, isListed, list, lowest, readPiece, rise, sumPiece } from './reading'
import { isLeaf, stateBehind, type Leaf, type Tree } from './tree'

const UNLIMITED = 2 ** 30
/** How many leaves may still be read. */
let budget = UNLIMITED

/**
 * Adds up the brackets of a part of the text. With these numbers, whole branches of the tree can be
 * skipped when looking for the other end of a pair. Returns false if the budget is used up. What
 * was read until then stays known.
 */
function sum(tree: Tree, state: number, lexer: Lexer): boolean {
  if (tree.summed === state) return true
  if (isLeaf(tree)) {
    if (budget-- <= 0) return false
    sumLeaf(tree, state, lexer)
  } else {
    const { left, right } = tree
    if (!sum(left, state, lexer) || !sum(right, stateBehind(left, state, lexer), lexer))
      return false
    tree.rise = left.rise + right.rise
    tree.lowest = Math.min(left.lowest, left.rise + right.lowest)
  }
  tree.summed = state
  return true
}

function sumLeaf(leaf: Leaf, state: number, lexer: Lexer): void {
  let total = 0
  let least = 0
  for (let at = 0; at < leaf.length;) {
    const to = endOfPiece(leaf, at, leaf.length)
    state = sumPiece(leaf, at, to, state, lexer)
    least = Math.min(least, total + lowest)
    total += rise
    at = to
  }
  leaf.rise = total
  leaf.lowest = least
}

/**
 * Reads the brackets before a position, but of no more than `leaves` parts of the text. Returns
 * whether all are known, so that {@link depthAt} takes no time.
 */
export function readBrackets(tree: Tree, to: number, lexer: Lexer, leaves: number): boolean {
  budget = leaves
  let state = 0
  let isKnown = true
  while (isKnown && !isLeaf(tree) && to < tree.length) {
    const { left } = tree
    if (to < left.length) tree = left
    else {
      isKnown = sum(left, state, lexer)
      state = stateBehind(left, state, lexer)
      to -= left.length
      tree = tree.right
    }
  }
  isKnown &&= to < tree.length || sum(tree, state, lexer)
  budget = UNLIMITED
  return isKnown
}

export function depthAt(tree: Tree, position: number, lexer: Lexer): number {
  let state = 0
  let depth = 0
  while (!isLeaf(tree)) {
    const { left } = tree
    if (position < left.length) tree = left
    else {
      sum(left, state, lexer)
      position -= left.length
      depth += left.rise
      state = stateBehind(left, state, lexer)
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
/** Where a search puts what it finds, instead of ending there. */
let all: number[] | undefined

/**
 * The last bracket before a position that is still open there, or -1. This and {@link closerAfter}
 * read nothing but the text between the position and the bracket.
 */
export function openerBefore(
  tree: Tree,
  position: number,
  lexer: Lexer,
  openers?: number[]
): number {
  depth = 0
  all = openers
  return searchBack(tree, 0, position, 0, lexer)
}

/** Whether the sum is known, or quick to find out. Otherwise it is better to search the halves. */
const isSummed = (tree: Tree, state: number, lexer: Lexer): boolean =>
  tree.summed === state || (isLeaf(tree) && sum(tree, state, lexer))

function searchBack(
  tree: Tree,
  start: number,
  before: number,
  state: number,
  lexer: Lexer
): number {
  if (before <= start) return -1
  const isWhole = before >= start + tree.length
  // Going back, the text rises by as much as it does after its lowest point.
  if (isWhole && isSummed(tree, state, lexer) && depth + tree.rise - tree.lowest < 1) {
    depth += tree.rise
    return -1
  }
  if (isLeaf(tree)) {
    return searchBackInLeaf(tree, start, 0, Math.min(tree.length, before - start), state, lexer)
  }
  const { left, right } = tree
  const middle = start + left.length
  let at = searchBack(right, middle, before, stateBehind(left, state, lexer), lexer)
  if (at < 0) at = searchBack(left, start, before, state, lexer)
  // Both halves were read, so the next search can skip them at once.
  if (at < 0 && isWhole) sum(tree, state, lexer)
  return at
}

/** Its pieces have to be entered from the left, and are looked at on the way back. */
function searchBackInLeaf(
  leaf: Leaf,
  start: number,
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
  // Most answers are in the last piece, right before the position.
  const isLast = to >= end && isListed
  const inRest = searchBackInLeaf(leaf, start, to, end, after, lexer)
  if (inRest >= 0) return inRest
  if (depth + pieceRise - pieceLowest < 1) {
    depth += pieceRise
    return -1
  }
  if (!isLast) readPiece(leaf, from, to, state, lexer)
  const { data, count } = list
  for (let index = count - 1; index >= 0; index--) {
    depth += data[index]! & 1 ? -1 : 1
    if (depth <= 0) continue
    const at = start + from + (data[index]! >> 1)
    if (!all) return at
    all.push(at)
    depth = 0
  }
  return -1
}

/** The first bracket from a position up to `end` that closes what is open there, or -1. */
export function closerAfter(
  tree: Tree,
  position: number,
  end: number,
  lexer: Lexer,
  closers?: number[]
): number {
  depth = 0
  all = closers
  return searchOn(tree, 0, position, end, 0, lexer)
}

function searchOn(
  tree: Tree,
  start: number,
  from: number,
  end: number,
  state: number,
  lexer: Lexer
): number {
  if (start >= end || from >= start + tree.length) return -1
  const isWhole = from <= start && end >= start + tree.length
  if (isWhole && isSummed(tree, state, lexer) && depth + tree.lowest >= 0) {
    depth += tree.rise
    return -1
  }
  if (isLeaf(tree)) {
    return searchOnInLeaf(
      tree,
      start,
      from - start,
      Math.min(tree.length, end - start),
      state,
      lexer
    )
  }
  const { left, right } = tree
  let at = searchOn(left, start, from, end, state, lexer)
  if (at < 0)
    at = searchOn(right, start + left.length, from, end, stateBehind(left, state, lexer), lexer)
  if (at < 0 && isWhole) sum(tree, state, lexer)
  return at
}

function searchOnInLeaf(
  leaf: Leaf,
  start: number,
  from: number,
  end: number,
  state: number,
  lexer: Lexer
): number {
  for (let at = 0; at < end;) {
    const to = endOfPiece(leaf, at, end)
    const after = sumPiece(leaf, at, to, state, lexer)
    if (to > from) {
      if (at >= from && depth + lowest >= 0) depth += rise
      else {
        if (!isListed) readPiece(leaf, at, to, state, lexer)
        const { data, count } = list
        for (let index = 0; index < count; index++) {
          const place = at + (data[index]! >> 1)
          if (place < from) continue
          depth += data[index]! & 1 ? -1 : 1
          if (depth >= 0) continue
          if (!all) return start + place
          all.push(start + place)
          depth = 0
        }
      }
    }
    state = after
    at = to
  }
  return -1
}
