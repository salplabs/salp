import type { Text } from '../text/text'
import { columnAt } from '../text/columns'
import { charBeside, replaceSelections } from './commands'
import type { EditorModel } from './editorModel'
import { mainRange, rangeFrom, rangeTo, type Replacement, type SelectionRange } from './selection'

/** Farther than this, Enter does not look for the start or end of a comment. */
const FARTHEST = 20_000
/** Parts of the text whose brackets Enter may read, should they not be known yet. */
const PIECES = 32
const BRACKETS = '{}[]()'

export interface Indentation {
  /** One level. */
  readonly unit: string
  readonly tabSize: number
}

const spaceAtStart = (line: string): string => /^[ \t]*/.exec(line)![0]

/** Starts a new line in place of every selection, with the indentation that belongs there. */
export function insertNewline(model: EditorModel, indentation: Indentation, isSmart = true): void {
  const { text, language } = model
  const knowsBrackets = !!language.findBrackets && text.readBrackets(PIECES)
  replaceSelections(
    model,
    range =>
      (isSmart && continueComment(model, range)) ||
      language.newline?.(text, range, indentation.unit, isSmart) ||
      newline(text, range, indentation, knowsBrackets)
  )
}

function newline(
  text: Text,
  range: SelectionRange,
  indentation: Indentation,
  knowsBrackets: boolean
): Replacement {
  const { from: lineFrom, to: lineTo } = text.line(text.lineAt(rangeTo(range)))
  // Spaces around the caret do not move to the new line.
  const after = text.slice(rangeTo(range), Math.min(lineTo, rangeTo(range) + FARTHEST))
  const to = rangeTo(range) + spaceAtStart(after).length
  let from = rangeFrom(range)
  if (from > lineFrom && from < lineFrom + 200 && !text.slice(lineFrom, from).trim())
    from = lineFrom

  const indent = indentAt(text, rangeFrom(range), indentation, knowsBrackets)
  if (!knowsBrackets || !closes(text, to)) return { from, to, insert: `\n${indent}` }
  const opener = text.openerBefore(to)
  const outer = opener < 0 ? '' : indentOfLine(text, opener, indentation)
  const isBetween =
    opener >= 0 &&
    from - opener < 200 &&
    !text.slice(opener + 1, Math.max(opener + 1, from)).trim() &&
    BRACKETS.indexOf(charBeside(text, opener, 1)) + 1 === BRACKETS.indexOf(charBeside(text, to, 1))
  // Between two brackets, the closing one gets a line of its own as well.
  return isBetween
    ? { from, to, insert: `\n${indent}\n${outer}`, caret: indent.length + 1 }
    : { from, to, insert: `\n${outer}` }
}

/** Whether a bracket that counts closes at a position. */
const closes = (text: Text, position: number): boolean =>
  '}])'.includes(charBeside(text, position, 1) || ' ') &&
  text.depthAt(position + 1) < text.depthAt(position)

/** The indentation of a new line at a position. */
function indentAt(
  text: Text,
  position: number,
  indentation: Indentation,
  knowsBrackets: boolean
): string {
  let line = text.lineAt(position)
  let lineFrom = text.lineStart(line)
  let before = text.slice(lineFrom, Math.min(position, lineFrom + FARTHEST))
  const opener = knowsBrackets ? text.openerBefore(position) : -1
  if (opener < 0) return inUnits(spaceAtStart(before), indentation)
  const nested = indentOfLine(text, opener, indentation) + indentation.unit
  while (!before.trim() && line > 0) {
    lineFrom = text.lineStart(--line)
    before = text.slice(lineFrom, Math.min(text.lineEnd(line), lineFrom + FARTHEST))
  }
  if (opener >= lineFrom) return nested
  // A line before it at the same depth knows better, whatever its indentation is.
  const indent = spaceAtStart(before)
  const closers = /^[\]})]*/.exec(before.slice(indent.length))![0].length
  const isSibling = text.depthAt(lineFrom + indent.length + closers) === text.depthAt(position)
  return isSibling ? inUnits(indent, indentation) : nested
}

function indentOfLine(text: Text, position: number, indentation: Indentation): string {
  const { from, to } = text.line(text.lineAt(position))
  return inUnits(spaceAtStart(text.slice(from, Math.min(to, from + FARTHEST))), indentation)
}

/** Writes indentation the way the project wants it, unless it is not a whole number of levels. */
function inUnits(indent: string, { unit, tabSize }: Indentation): string {
  const columns = columnAt(indent, indent.length, tabSize)
  const width = columnAt(unit, unit.length, tabSize)
  return columns % width ? indent : unit.repeat(columns / width)
}

/** The indentation of a line that starts with a closing bracket: that of the opening one. */
function closerIndent(text: Text, position: number, indentation: Indentation): string | undefined {
  if (!text.readBrackets(PIECES) || !closes(text, position)) return undefined
  const opener = text.openerBefore(position)
  return opener < 0 ? undefined : indentOfLine(text, opener, indentation)
}

/** Continues a comment like this one, and closes it if it is new. */
function continueComment(
  { text, language }: EditorModel,
  range: SelectionRange
): Replacement | null {
  const { blockComment, isBlockComment } = language
  const from = rangeFrom(range)
  if (!blockComment || !isBlockComment?.(text.stateAt(from))) return null
  const [open, close] = blockComment
  let to = rangeTo(range)
  const line = text.lineAt(from)
  let first = line
  while (
    first > 0 &&
    from - text.lineStart(first) < FARTHEST &&
    isBlockComment(text.stateAt(text.lineStart(first)))
  )
    first--
  const openerFrom = text.lineStart(first)
  const openerLine = text.slice(openerFrom, Math.min(text.lineEnd(first), openerFrom + FARTHEST))
  let opener = openerLine.indexOf(open)
  while (opener >= 0 && !isBlockComment(text.stateAt(openerFrom + opener + open.length)))
    opener = openerLine.indexOf(open, opener + 1)
  if (opener < 0 || from < openerFrom + opener + open.length) return null

  const rest = text.slice(from, Math.min(text.length, from + FARTHEST))
  const end = rest.indexOf(close)
  const nextOpen = rest.indexOf(open)
  const isClosed = end >= 0 && (nextOpen < 0 || end < nextOpen)
  if (isClosed && to > from + end) return null
  const isFirst = line === first
  const star = isFirst
    ? undefined
    : /^([\t ]*)\*(?!\/)/.exec(text.slice(text.lineStart(line), from))?.[1]
  const indent = star ?? `${spaceAtStart(openerLine)} `
  const lineTo = text.lineEnd(text.lineAt(to))
  to += spaceAtStart(text.slice(to, Math.min(lineTo, to + FARTHEST))).length
  const next = `\n${indent}* `
  const isAtEnd = text.slice(to, Math.min(text.length, to + close.length)) === close
  const closing = isAtEnd
    ? `\n${indent}`
    : isFirst && !isClosed && to === lineTo
      ? `\n${indent}${close}`
      : ''
  return { from, to, insert: next + closing, caret: next.length }
}

/** Aligns a closing bracket that was just typed at the start of a line with its opening one. */
export function alignCloser(model: EditorModel, indentation: Indentation): void {
  const { text, selection, language } = model
  if (selection.ranges.length > 1 || !language.findBrackets) return
  const { head } = mainRange(selection)
  const { from } = text.line(text.lineAt(head))
  const before = text.slice(from, head - 1)
  if (before.length > 200 || before.trim()) return
  const indent = closerIndent(text, head - 1, indentation)
  if (indent === undefined || indent === before) return
  model.edit({ changes: [{ from, to: head - 1, insert: text.create(indent) }], group: 'type' })
}
