import { composeFlow, UNCHANGED, type Flow } from './flow'
import { noLexer, type Lexer } from './lexer'
import type { Text } from './text'
import {
  breaksBefore,
  buildTree,
  CHUNK_SIZE,
  createLeaf,
  cutLeaf,
  isLeaf,
  join,
  scratchBuffer,
  MERGE_SIZE,
  none,
  type Leaf,
  type MaybeTree,
  type Tree
} from './tree'

export interface TextEdit {
  readonly from: number
  readonly to: number
  readonly insert: Text
}

/** Copying and lexing this much text takes less time than keeping it apart. */
const NEARBY = 1024

export const editTree = createEditor()

/** Reuse the walk for ordinary edits. A lexer may itself edit another document. */
function createEditor() {
  const lineScratch = scratchBuffer()
  const empty: readonly TextEdit[] = []
  let edits = empty
  let index = 0
  let lexer = noLexer
  /** Everything before this place in the old text is either taken over or deleted. */
  let done = 0
  /** Text that waits to become a leaf, and the newlines in it. */
  let run = ''
  let breaks: Uint16Array | undefined
  let count = 0
  /** What the run does to the lexer, or -1 if it has to be read for that. */
  let flow: Flow = UNCHANGED
  /** What the leaf that is being edited turns into. Emptied, not replaced, as every key needs one. */
  const parts: Tree[] = []

  function flush(): void {
    if (!run) return
    // Joins what the run was added up from, or it keeps the old chunks. Most lexers do that as well.
    if (flow < 0) run.charCodeAt(0)
    parts.push(createLeaf(run, count ? breaks!.slice(0, count) : none, lexer, flow))
    run = ''
    count = 0
    flow = UNCHANGED
  }

  /** Adds a part of a leaf to the run, with its newlines from the one at `line`. Returns the next. */
  function add(leaf: Leaf, start: number, length: number, line: number): number {
    if (run.length + length > CHUNK_SIZE) flush()
    const { text, breaks: from } = leaf.chunk
    const end = start + length
    const shift = run.length - start
    // Typing adds one leaf to another, and both know their part.
    flow = flow < 0 || length < leaf.length ? -1 : composeFlow(flow, leaf.flow)
    run += text.slice(start, end)
    while (line < from.length && from[line]! < end)
      (breaks ??= lineScratch())[count++] = from[line++]! + shift
    return line
  }

  function insertNext(): void {
    const { to, insert } = edits[index++]!
    done = to
    const root = insert.rescan(lexer)['root']
    if (!root) return
    if (root.length <= NEARBY && isLeaf(root))
      add(root, root.from, root.length, breaksBefore(root.chunk, root.from))
    else {
      flush()
      parts.push(root)
    }
  }

  function takeParts(): MaybeTree {
    const result = buildTree(parts, 0, parts.length)
    // Unlike a length of 0, this keeps the room.
    while (parts.pop());
    return result
  }

  /** Where the next edit starts. */
  const startOf = () => edits[index]?.from ?? Infinity

  function walk(tree: Tree, start: number): MaybeTree {
    const end = start + tree.length
    if (done >= end) return null
    // An overwrite at the boundary belongs to the right subtree. Let small pieces
    // on the left absorb it so that typing forward does not create a leaf per key.
    if (!run && done <= start && startOf() >= end) {
      if (startOf() > end || (tree.length > MERGE_SIZE && edits[index]!.to > end)) return tree
    }
    if (!isLeaf(tree)) {
      const left = walk(tree.left, start)
      return join(left, walk(tree.right, start + tree.left.length), tree)
    }
    const { chunk } = tree
    /** The first newline that is not copied yet. Leaves that are kept do not need it. */
    let line: number | undefined
    done = Math.max(done, start)
    for (;;) {
      const next = startOf()
      const length = Math.min(end, next) - done
      if (length > 0) {
        const from = tree.from + done - start
        // Gaps between edits are copied, and so is what is left of a leaf next to little text.
        if (next - done <= NEARBY || run.length + length <= MERGE_SIZE) {
          line ??= breaksBefore(chunk, from)
          while (line < chunk.breaks.length && chunk.breaks[line]! < from) line++
          line = add(tree, from, length, line)
        } else {
          flush()
          parts.push(length === tree.length ? tree : cutLeaf(chunk, from, length, lexer))
        }
        done += length
      }
      if (next > end) break
      insertNext()
    }
    // Ending runs where a leaf ended keeps the shape of the tree. Each caret that types has a small one.
    if (run.length > CHUNK_SIZE / 2 || (tree.length <= MERGE_SIZE && startOf() > end + NEARBY))
      flush()
    return takeParts()
  }

  /**
   * Makes sorted edits in one walk over the text. Trees without an edit are shared. The rest becomes
   * runs of up to one chunk, whose newlines are those of their parts, moved. Nothing searches for
   * them.
   */
  return function edit(tree: MaybeTree, all: readonly TextEdit[], by: Lexer): MaybeTree {
    if (edits !== empty) return createEditor()(tree, all, by)
    edits = all
    lexer = by
    index = done = 0
    try {
      const edited = tree && walk(tree, 0)
      while (edits[index]) insertNext()
      flush()
      return join(edited, buildTree(parts, 0, parts.length))
    } finally {
      edits = empty
      lexer = noLexer
      run = ''
      flow = UNCHANGED
      count = 0
      breaks = undefined
      while (parts.pop());
    }
  }
}
