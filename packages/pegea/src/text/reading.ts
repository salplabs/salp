import { grow } from '../buffers'
import type { Lexer } from './lexer'
import type { Leaf } from './tree'

/** Characters per block. A question about a leaf reads at most about two of them. */
export const BLOCK_SIZE = 512
/** Shorter chunks are read whole each time. */
const SHORTEST_INDEXED = 1024
/** Numbers per block: the state it was read in, the state behind it, and its rise and least depth. */
const FIELDS = 3
const HALF = 1 << 16

/**
 * What each block of a chunk adds up to, filled in when it is first read. Leaves cut from a chunk
 * share it, so an edit does not make the rest of its chunk be read again. A block that is entered
 * in another state than before is simply replaced.
 */
export interface ChunkIndex {
  readonly lexer: Lexer
  readonly blocks: Int32Array
}

/** The brackets of a piece of text, reused by whoever looks for them. */
export class BracketList {
  count = 0
  data = new Int32Array(BLOCK_SIZE)

  /** `at` is relative to where the search started. */
  add(at: number, closes: number): void {
    if (this.count === this.data.length) this.data = grow(this.data)
    this.data[this.count++] = (at << 1) | closes
  }
}

/** The brackets of the last piece that was read, relative to its start. */
export const list = new BracketList()
/** Whether {@link list} has the brackets of the last piece that was added up. */
export let isListed = false
/** What the last piece adds up to. */
export let rise = 0
export let lowest = 0

export function setSum(newRise: number, newLowest: number): void {
  isListed = false
  rise = newRise
  lowest = newLowest
}

/** Where the piece ends that starts at `at`, both relative to the leaf. */
export function endOfPiece(leaf: Leaf, at: number, end: number): number {
  const place = leaf.from + at
  return Math.min(end, place - (place % BLOCK_SIZE) + BLOCK_SIZE - leaf.from)
}

/** Fills {@link list} with the brackets of a piece and adds them up. Returns the state behind it. */
export function readPiece(
  leaf: Leaf,
  from: number,
  to: number,
  state: number,
  lexer: Lexer
): number {
  return readString(leaf.chunk.text, state, lexer, leaf.from, from, to)
}

export function readString(
  text: string,
  state: number,
  lexer: Lexer,
  start = 0,
  from = 0,
  to = text.length
) {
  list.count = 0
  const after = lexer.findBrackets!(text, start + from, start + to, state, list, start)
  rise = 0
  lowest = 0
  isListed = true
  const { data, count } = list
  for (let index = 0; index < count; index++) {
    rise += data[index]! & 1 ? -1 : 1
    if (rise < lowest) lowest = rise
  }
  return after
}

/** Like {@link readPiece}, but whole blocks are only read once, and then not listed. */
export function sumPiece(
  leaf: Leaf,
  from: number,
  to: number,
  state: number,
  lexer: Lexer
): number {
  const { chunk } = leaf
  if (to - from < BLOCK_SIZE || chunk.text.length < SHORTEST_INDEXED)
    return readPiece(leaf, from, to, state, lexer)
  let { index } = chunk
  if (index?.lexer !== lexer) {
    const blocks = new Int32Array(Math.floor(chunk.text.length / BLOCK_SIZE) * FIELDS).fill(-1)
    index = chunk.index = { lexer, blocks }
  }
  const { blocks } = index
  const at = ((leaf.from + from) / BLOCK_SIZE) * FIELDS
  if (blocks[at] !== state) {
    blocks[at + 1] = lexer.sumBrackets
      ? lexer.sumBrackets(chunk.text.slice(leaf.from + from, leaf.from + to), state)
      : readPiece(leaf, from, to, state, lexer)
    blocks[at + 2] = rise * HALF - lowest
    blocks[at] = state
    return blocks[at + 1]!
  }
  const sums = blocks[at + 2]!
  // Not negated, because -0 would be an allocated number.
  setSum(sums >> 16, 0 - (sums & (HALF - 1)))
  return blocks[at + 1]!
}

/** The state at a place in a leaf that starts in `state`. */
export function stateInLeaf(leaf: Leaf, end: number, state: number, lexer: Lexer): number {
  if (!lexer.findBrackets || leaf.chunk.text.length < SHORTEST_INDEXED)
    return lexer.advance(leaf.chunk.text, leaf.from, leaf.from + end, state)
  for (let at = 0; at < end;) {
    const to = endOfPiece(leaf, at, end)
    state = sumPiece(leaf, at, to, state, lexer)
    at = to
  }
  return state
}
