import type { Lexer } from './lexer'
import {
  BLOCK_SIZE,
  endOfBlock,
  FIELDS,
  HALF,
  listBlock,
  lowest,
  readBlocks,
  rise,
  sumLeaf
} from './reading'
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
    sumLeaf(tree, tree.length, state, lexer)
    tree.rise = rise
    tree.lowest = lowest
  } else {
    const { left, right } = tree
    if (!sum(left, state, lexer) || !sum(right, stateBehind(left, state, lexer), lexer))
      return false
    tree.rise = left.rise! + right.rise!
    tree.lowest = Math.min(left.lowest!, left.rise! + right.lowest!)
  }
  tree.summed = state
  return true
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
      depth += left.rise!
      state = stateBehind(left, state, lexer)
      tree = tree.right
    }
  }
  if (!position) return depth
  const at = tree.from + position
  const block = Math.floor((at - 1) / BLOCK_SIZE)
  readBlocks(tree, Math.floor(tree.from / BLOCK_SIZE), block + 1, state, lexer)
  depth += rise
  const base = Math.max(tree.from, block * BLOCK_SIZE)
  for (const bracket of listBlock(tree, block, lexer))
    if (base + (bracket >> 1) >= at) depth += bracket & 1 ? 1 : -1
  return depth
}

/** What a search goes through, and in which direction. */
let from = 0
let end = 0
let isBack = false
/** How many pairs it is inside of that it met on its way. */
let depth = 0
/** Where a search puts what it finds, instead of ending there. */
let all: number[] | undefined

/**
 * Looks for the first bracket between two positions that has no other end on the way, or back for
 * the last one. Reads nothing but the text up to there. Returns -1 if there is none.
 */
export function findBracket(
  tree: Tree,
  first: number,
  last: number,
  back: boolean,
  lexer: Lexer,
  found?: number[]
): number {
  from = first
  end = last
  isBack = back
  depth = 0
  all = found
  return search(tree, 0, 0, lexer)
}

function search(tree: Tree, start: number, state: number, lexer: Lexer): number {
  if (start >= end || from >= start + tree.length) return -1
  const isWhole = from <= start && end >= start + tree.length
  // If the sum is not known yet, it is better to search the halves. Going back, the text rises by as
  // much as it does after its lowest point.
  if (
    isWhole &&
    (isLeaf(tree) || tree.summed === state) &&
    sum(tree, state, lexer) &&
    depth + tree.lowest! >= (isBack ? tree.rise! : 0)
  ) {
    depth += isBack ? -tree.rise! : tree.rise!
    return -1
  }
  if (isLeaf(tree)) return searchLeaf(tree, start, state, lexer)
  const { left, right } = tree
  let at = -1
  for (let half = 0; half < 2 && at < 0; half++)
    at =
      isBack === !half
        ? search(right, start + left.length, stateBehind(left, state, lexer), lexer)
        : search(left, start, state, lexer)
  // Both halves were read, so the next search can skip them at once.
  if (at < 0 && isWhole) sum(tree, state, lexer)
  return at
}

function searchLeaf(leaf: Leaf, start: number, state: number, lexer: Lexer): number {
  // All places are relative to the chunk.
  start -= leaf.from
  const low = Math.max(from - start, leaf.from)
  const high = Math.min(end - start, leaf.from + leaf.length)
  const first = Math.floor(leaf.from / BLOCK_SIZE)
  const last = Math.floor((high - 1) / BLOCK_SIZE)
  const step = isBack ? -1 : 1
  let inside = depth
  let block = isBack ? last : Math.floor(low / BLOCK_SIZE)
  // Blocks have to be entered from the left.
  let after = readBlocks(leaf, first, isBack ? last + 1 : block, state, lexer)
  const { blocks } = leaf.chunk.index!
  for (; block >= first && block <= last; block += step) {
    let base = block * BLOCK_SIZE
    if (!isBack) after = readBlocks(leaf, block, block + 1, after, lexer)
    if (base < leaf.from) {
      // The leaf lacks the start of this block, which is read each time.
      base = leaf.from
      if (isBack) readBlocks(leaf, block, block + 1, state, lexer)
    } else if (base >= low && (block < last || endOfBlock(leaf, block) <= high)) {
      const sums = blocks[block * FIELDS + 2]!
      const total = sums >> 16
      // Going back, the text rises by as much as it does after its lowest point.
      if (inside >= (sums & (HALF - 1)) + (isBack ? total : 0)) {
        inside += total * step
        continue
      }
    }
    const found = listBlock(leaf, block, lexer)
    let next = isBack ? found.length - 1 : 0
    for (; next >= 0 && next < found.length; next += step) {
      const at = base + (found[next]! >> 1)
      if (at < low || at >= high) continue
      inside += found[next]! & 1 ? -step : step
      if (inside >= 0) continue
      if (!all) return start + at
      all.push(start + at)
      inside = 0
    }
  }
  depth = inside
  return -1
}
