import { charBeside, moveByCharacter, moveSelection } from '../model/commands'
import { createSelection, isCaret, type Selection, type SelectionRange } from '../model/selection'
import { columnAt, offsetAt, startsPair } from '../text/columns'
import type { Text } from '../text/text'
import type { EditorView } from './editorView'
import { LONGEST_WHOLE_LINE } from './row'

/**
 * Moves the carets by rows of the screen, over folded lines and through wrapped ones. Returns the
 * columns that they aim for. Passing them to the next move keeps the column across shorter rows.
 */
export function moveByRows(
  view: EditorView,
  rows: number,
  extend: boolean,
  goals?: readonly number[]
): readonly number[] {
  const { model, layout, tabSize } = view
  const { text } = model
  const { ranges } = model.selection
  const indent = (line: number, segment: number) => (segment && view.breaksOf(line)?.indent) || 0
  const columnOf = ({ head }: SelectionRange) => {
    const line = text.lineAt(head)
    const start = text.lineStart(line)
    const segment = view.segmentOf(line, head - start)
    return (
      indent(line, segment) +
      measureColumns(text, tabSize, start + view.segmentStart(line, segment), head)
    )
  }
  const aims = goals?.length === ranges.length ? goals : ranges.map(columnOf)

  moveSelection(model, extend, ({ head }, index) => {
    let line = text.lineAt(head)
    let segment = 0
    if (view.wrapColumns) {
      segment = view.segmentOf(line, head - text.lineStart(line))
      for (let left = Math.abs(rows); left > 0; left--)
        if (rows < 0) {
          if (segment) segment--
          else {
            line = layout.moveBy(line, -1)
            if (line < 0) return 0
            segment = view.rowCount(line) - 1
          }
        } else if (segment + 1 < view.rowCount(line)) segment++
        else {
          line = layout.moveBy(line, 1)
          if (line >= text.lines) return text.length
          segment = 0
        }
    } else {
      line = layout.moveBy(line, rows)
      if (line < 0) return 0
      if (line >= text.lines) return text.length
    }
    const start = text.lineStart(line)
    const from = start + view.segmentStart(line, segment)
    const to = view.wrapColumns ? start + view.segmentStart(line, segment + 1) : text.lineEnd(line)
    const aim = Math.max(0, aims[index]! - indent(line, segment))
    const position = measureColumns(text, tabSize, from, to, aim)
    // The end of a wrapped row is the start of the next one.
    return position === to && to > from && segment + 1 < view.rowCount(line)
      ? moveByCharacter(text, to, -1)
      : position
  })
  return model.selection.ranges.length === aims.length ? aims : []
}

/** The column at the end of a part of a line, or the offset in it that is nearest to `aim`. */
export function measureColumns(
  text: Text,
  tabSize: number,
  from: number,
  to: number,
  aim?: number
) {
  let column = 0
  while (from < to) {
    let end = Math.min(to, from + LONGEST_WHOLE_LINE * 2)
    // Both halves of a pair belong to the next piece.
    if (end < to && startsPair(charBeside(text, end, -1))) end--
    const part = text.slice(from, end)
    const next = columnAt(part, part.length, tabSize, 0, column)
    if (next > aim!) return from + offsetAt(part, aim!, tabSize, 0, column)
    column = next
    from = end
  }
  return aim === undefined ? column : to
}

/** More carets than this are of no use, but would slow every key down. */
const HIGHEST_RECTANGLE = 10_000

interface Corner {
  readonly line: number
  readonly column: number
}

/** Selects the same columns in neighbouring lines. */
export function rectangle({ model, tabSize }: EditorView, start: Corner, end: Corner): Selection {
  const { text } = model
  const ranges: SelectionRange[] = []
  const step = start.line < end.line ? 1 : -1
  const count = Math.min(Math.abs(end.line - start.line) + 1, HIGHEST_RECTANGLE)
  for (let index = 0; index < count; index++) {
    const { from, to } = text.line(start.line + index * step)
    const line = to - from <= LONGEST_WHOLE_LINE && text.slice(from, to)
    ranges.push({
      anchor: line
        ? from + offsetAt(line, start.column, tabSize)
        : measureColumns(text, tabSize, from, to, start.column),
      head: line
        ? from + offsetAt(line, end.column, tabSize)
        : measureColumns(text, tabSize, from, to, end.column)
    })
  }
  // Lines that are too short for the columns only get a caret if all are.
  const reached = ranges.filter(range => !isCaret(range))
  const chosen = reached.length ? reached : ranges
  return createSelection(chosen, chosen.length - 1)
}
