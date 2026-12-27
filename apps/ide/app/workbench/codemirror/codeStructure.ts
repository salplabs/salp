import { language, LRLanguage, type Language } from '@codemirror/language'
import {
  countColumn,
  StateField,
  Transaction,
  type EditorState,
  type Text
} from '@codemirror/state'
import { NodeProp } from '@lezer/common'

/**
 * Structure shared by indent guides, the active block guide and sticky
 * scroll: whether the grammar's tree carries brackets, and otherwise the
 * document's own indentation. Every walk here is bounded, so costs follow the
 * viewport and never the document size.
 */

const bracketGrammars = new WeakMap<Language, boolean>()
/**
 * Whether the active grammar marks its brackets in the syntax tree
 * (`closedBy`/`openedBy`). Stream languages such as Molang, tree-less
 * languages and plain text do not; they use text and indentation instead.
 */
export function treeMarksBrackets(state: EditorState): boolean {
  const active = state.facet(language)
  if (!(active instanceof LRLanguage)) return false
  let marks = bracketGrammars.get(active)
  if (marks === undefined) {
    marks = active.parser.nodeSet.types.some(type => !!type.prop(NodeProp.closedBy))
    bracketGrammars.set(active, marks)
  }
  return marks
}

/** Lines sampled to find a document's indentation step. */
const STEP_SAMPLE_LINES = 2000

/**
 * Columns per indentation level as the document is written. Editors always
 * insert tabs (`indentUnit` is `\t`), so the unit says nothing about a
 * 2-space file; the most common change in leading spaces between
 * neighbouring lines does. Tab-indented and unindented text use the tab size.
 */
export function detectIndentStep(doc: Text, tabSize: number): number {
  return measureIndent(doc, tabSize).step
}

type IndentStep = { step: number; found: boolean }

function measureIndent(doc: Text, tabSize: number): IndentStep {
  let tabbed = 0
  let spaced = 0
  let previous = 0
  const deltas = new Uint32Array(9)
  const lines = Math.min(doc.lines, STEP_SAMPLE_LINES)
  for (let number = 1; number <= lines; number++) {
    const text = doc.line(number).text
    let spaces = 0
    while (spaces < text.length && text.charCodeAt(spaces) === 32) spaces++
    if (spaces === text.length) continue
    if (text.charCodeAt(spaces) === 9) {
      tabbed++
      continue
    }
    if (spaces) spaced++
    // One-column steps are alignment (` * ` in block comments), not nesting.
    const delta = Math.abs(spaces - previous)
    if (delta >= 2 && delta <= 8) deltas[delta]!++
    previous = spaces
  }
  const found = tabbed + spaced > 0
  if (tabbed >= spaced) return { step: tabSize, found }
  let best = 0
  for (let delta = 2; delta <= 8; delta++) if (deltas[delta]! > deltas[best]!) best = delta
  return { step: best || tabSize, found }
}

function measureStep(state: EditorState): IndentStep {
  return measureIndent(state.doc, state.tabSize)
}

function insertsLineBreak(transaction: Transaction): boolean {
  let breaks = false
  transaction.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
    if (!breaks && inserted.lines > 1) breaks = true
  })
  return breaks
}

/**
 * The document's indentation step, measured when the document is created or
 * replaced from outside (a reload, a switch), and again while a new file has
 * no indentation yet. Typing never re-measures, so keystrokes stay cheap.
 */
export const indentStepField = StateField.define<IndentStep>({
  create: measureStep,
  update(value, transaction) {
    const { startState, state } = transaction
    if (startState.tabSize !== state.tabSize) return measureStep(state)
    if (!transaction.docChanged || !insertsLineBreak(transaction)) return value
    const external = transaction.annotation(Transaction.userEvent) === undefined
    return external || !value.found ? measureStep(state) : value
  }
})

export function indentStep(state: EditorState): number {
  return (state.field(indentStepField, false) ?? measureStep(state)).step
}

/** Indent level of a line in steps, or null for a blank line. */
export function lineLevel(text: string, tabSize: number, step: number): number | null {
  let end = 0
  while (end < text.length && (text.charCodeAt(end) === 32 || text.charCodeAt(end) === 9)) end++
  if (end === text.length) return null
  return Math.ceil(countColumn(text, tabSize, end) / step)
}

/** How far a blank line looks for the indentation of its neighbours. */
const BLANK_LOOKAROUND = 200

/** Blank lines take the deeper of their neighbours, so guides run through gaps in a block. */
export function blankLevel(doc: Text, line: number, tabSize: number, step: number): number {
  const neighbour = (direction: 1 | -1) => {
    for (
      let at = line + direction, n = 0;
      at >= 1 && at <= doc.lines && n < BLANK_LOOKAROUND;
      at += direction, n++
    ) {
      const level = lineLevel(doc.line(at).text, tabSize, step)
      if (level !== null) return level
    }
    return 0
  }
  return Math.max(neighbour(-1), neighbour(1))
}

/** How far indentation scopes look for their headers and ends. */
const SCOPE_LOOKAROUND = 2000

/** A block found by indentation: its header line, closing line and header level. */
type IndentationScope = {
  /** 1-based header line. */
  line: number
  /**
   * 1-based first line after the block, indented no deeper than the header
   * (past the end of the document when the block runs to its end).
   */
  endLine: number
  level: number
}

/**
 * Blocks enclosing `line` by indentation, outermost first: each header is the
 * nearest line above indented less than the one below it. Walks at most
 * {@link SCOPE_LOOKAROUND} lines each way; `innermost` limits the result to
 * the closest header, which also stops the forward walk at its end.
 */
export function indentationScopes(
  state: EditorState,
  line: number,
  innermost = false
): IndentationScope[] {
  const { doc, tabSize } = state
  if (line < 1 || line > doc.lines) return []
  const step = indentStep(state)
  const levelAt = (number: number) => lineLevel(doc.line(number).text, tabSize, step)
  let level = levelAt(line) ?? blankLevel(doc, line, tabSize, step)
  const headers: IndentationScope[] = []
  for (let at = line - 1; at >= 1 && level > 0 && line - at <= SCOPE_LOOKAROUND; at--) {
    const found = levelAt(at)
    if (found === null || found >= level) continue
    headers.push({ line: at, endLine: doc.lines + 1, level: found })
    level = found
    if (innermost) break
  }
  headers.reverse()
  // One forward pass closes headers innermost first.
  let open = headers.length
  let at = line + 1
  for (; open && at <= doc.lines && at - line <= SCOPE_LOOKAROUND; at++) {
    const found = levelAt(at)
    if (found === null) continue
    while (open && found <= headers[open - 1]!.level) headers[--open]!.endLine = at
  }
  if (open && at <= doc.lines)
    for (let index = 0; index < open; index++) headers[index]!.endLine = at
  return headers
}
