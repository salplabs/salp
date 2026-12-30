import { grow } from '../buffers'
import type { Lexer } from './lexer'
import type { Leaf } from './tree'

/** Characters per block, but for the last one of a chunk. A question reads at most about two. */
export const BLOCK_SIZE = 512
/** Numbers per block: the state it was read in, the state behind it, and its rise and least depth. */
export const FIELDS = 3
export const HALF = 1 << 16

/**
 * What each block of a chunk adds up to, filled in when it is first read. Leaves cut from a chunk
 * share it, so an edit does not make the rest of its chunk be read again. A block that is entered
 * in another state than before is simply replaced.
 */
export interface ChunkIndex {
  readonly lexer: Lexer
  readonly blocks: Int32Array
  /** The brackets of the blocks that something was looked for in, like those of {@link list}. */
  readonly found: (Int32Array | undefined)[]
}

/** The brackets of a piece of text, reused by whoever looks for them. */
export class BracketList {
  count = 0
  data = new Int32Array(BLOCK_SIZE)

  /** `at` is relative to where the search started. */
  add(at: number, closes: number): void {
    if (this.count === this.data.length) this.data = grow(this.data)
    this.data[this.count++] = (at << 1) | closes
    if (!closes) rise++
    else if (--rise < lowest) lowest = rise
  }
}

/** The brackets of the last piece that was read, relative to its start. */
const list = new BracketList()
/** What the last piece adds up to. */
export let rise = 0
export let lowest = 0

function setSum(newRise: number, newLowest: number): void {
  rise = newRise
  lowest = newLowest
}

/** Lists the brackets of a piece of a chunk and adds them up. Returns the state behind it. */
function readPiece(
  { chunk, from: first }: Leaf,
  from: number,
  to: number,
  state: number,
  lexer: Lexer
): number {
  list.count = rise = lowest = 0
  return lexer.findBrackets!(chunk.text, from, to, state, list, first)
}

/** Where a block ends in its chunk. The leaf may end before that. */
export const endOfBlock = ({ chunk }: Leaf, block: number): number =>
  Math.min(chunk.text.length, (block + 1) * BLOCK_SIZE)

/**
 * Adds up the blocks from `block` up to `last`, the first of which is entered in `state` and can be
 * behind the start of the leaf only in part. Whole ones are read once. Returns the state behind them.
 */
export function readBlocks(
  leaf: Leaf,
  block: number,
  last: number,
  state: number,
  lexer: Lexer
): number {
  const { chunk, from } = leaf
  let total = 0
  let least = 0
  if (block < last && block * BLOCK_SIZE < from) {
    state = readPiece(leaf, from, endOfBlock(leaf, block++), state, lexer)
    total = rise
    least = lowest
  }
  if (chunk.index?.lexer !== lexer) {
    const size = Math.ceil(chunk.text.length / BLOCK_SIZE) * FIELDS
    chunk.index = { lexer, blocks: new Int32Array(size).fill(-1), found: [] }
  }
  const { blocks, found } = chunk.index!
  for (; block < last; block++) {
    const at = block * FIELDS
    if (blocks[at] !== state) {
      const end = endOfBlock(leaf, block)
      blocks[at + 1] = readPiece(leaf, block * BLOCK_SIZE, end, state, lexer)
      blocks[at + 2] = rise * HALF - lowest
      blocks[at] = state
      found[block] = undefined
    }
    const sums = blocks[at + 2]!
    least = Math.min(least, total - (sums & (HALF - 1)))
    total += sums >> 16
    state = blocks[at + 1]!
  }
  setSum(total, least)
  return state
}

/** The brackets of a known block, or of the one whose start the leaf lacks, if it was read last. */
export function listBlock(leaf: Leaf, block: number, lexer: Lexer): Int32Array {
  const start = block * BLOCK_SIZE
  const { blocks, found } = leaf.chunk.index!
  if (start < leaf.from) return list.data.slice(0, list.count)
  if (!found[block]) {
    readPiece(leaf, start, endOfBlock(leaf, block), blocks[block * FIELDS]!, lexer)
    found[block] = list.data.slice(0, list.count)
  }
  return found[block]
}

/** Adds up the start of a leaf. Returns the state there. */
export function sumLeaf(leaf: Leaf, length: number, state: number, lexer: Lexer): number {
  const first = Math.floor(leaf.from / BLOCK_SIZE)
  const end = leaf.from + length
  const last = Math.floor(end / BLOCK_SIZE)
  state = readBlocks(leaf, first, last, state, lexer)
  const start = Math.max(leaf.from, last * BLOCK_SIZE)
  if (start < end) {
    const total = rise
    const least = lowest
    state = readPiece(leaf, start, end, state, lexer)
    setSum(total + rise, Math.min(least, total + lowest))
  }
  return state
}

/** The state at a place in a leaf that starts in `state`. */
export const stateInLeaf = (leaf: Leaf, end: number, state: number, lexer: Lexer): number =>
  lexer.findBrackets
    ? sumLeaf(leaf, end, state, lexer)
    : lexer.advance(leaf.chunk.text, leaf.from, leaf.from + end, state)
