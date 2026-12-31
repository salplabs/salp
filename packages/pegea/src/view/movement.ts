import { moveByCharacter, moveSelection } from '../model/commands'
import type { SelectionRange } from '../model/selection'
import { columnAt, offsetAt } from '../text/columns'
import type { EditorView } from './editorView'
import { LONGEST_WHOLE_LINE } from './row'

/** The text of a row and where it starts. Of a very long line, only the start counts. */
function rowText(view: EditorView, line: number, segment: number): { from: number; text: string } {
  const { text } = view.model
  const lineStart = text.lineStart(line)
  const from = lineStart + view.segmentStart(line, segment)
  const to = view.wrapColumns
    ? lineStart + view.segmentStart(line, segment + 1)
    : text.lineEnd(line)
  return { from, text: text.slice(from, Math.min(to, from + LONGEST_WHOLE_LINE * 2)) }
}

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
    const segment = view.segmentOf(line, head - text.lineStart(line))
    const row = rowText(view, line, segment)
    return head - row.from > row.text.length
      ? head - row.from
      : indent(line, segment) + columnAt(row.text, head - row.from, tabSize)
  }
  const aims = goals?.length === ranges.length ? goals : ranges.map(columnOf)
  const lastSegment = (line: number) =>
    view.segmentOf(line, text.lineEnd(line) - text.lineStart(line))

  moveSelection(model, extend, ({ head }, index) => {
    let line = text.lineAt(head)
    let segment = view.segmentOf(line, head - text.lineStart(line))
    if (view.wrapColumns)
      for (let left = Math.abs(rows); left > 0; left--)
        if (rows < 0) {
          if (segment) segment--
          else {
            line = layout.moveBy(line, -1)
            if (line < 0) return 0
            segment = lastSegment(line)
          }
        } else if (segment < lastSegment(line)) segment++
        else {
          line = layout.moveBy(line, 1)
          if (line >= text.lines) return text.length
          segment = 0
        }
    else {
      line = layout.moveBy(line, rows)
      if (line < 0) return 0
      if (line >= text.lines) return text.length
    }
    const row = rowText(view, line, segment)
    const aim = Math.max(0, aims[index]! - indent(line, segment))
    const offset =
      aim > row.text.length * tabSize && row.text.length > LONGEST_WHOLE_LINE
        ? Math.min(aim, text.lineEnd(line) - row.from)
        : offsetAt(row.text, aim, tabSize)
    // The end of a wrapped row is the start of the next one.
    const isWrapEnd = offset === row.text.length && offset > 0 && segment < lastSegment(line)
    return isWrapEnd ? moveByCharacter(text, row.from + offset, -1) : row.from + offset
  })
  return model.selection.ranges.length === aims.length ? aims : []
}
