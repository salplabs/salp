import { moveByCharacter, moveSelection } from '../model/commands'
import type { SelectionRange } from '../model/selection'
import { columnAt, offsetAt } from '../text/columns'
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
  /** Measure up to the caret, or stop at the offset nearest the requested column. */
  const measure = (from: number, to: number, aim?: number) => {
    let column = 0
    while (from < to) {
      const end = Math.min(to, from + LONGEST_WHOLE_LINE * 2)
      let part = text.slice(from, end)
      // Leave both halves of a surrogate pair for the next piece.
      if (end < to && (part.charCodeAt(part.length - 1) & 0xfc00) === 0xd800)
        part = part.slice(0, -1)
      if (aim === undefined || end < to) {
        const next = columnAt(part, part.length, tabSize, 0, column)
        if (aim === undefined || next <= aim) {
          column = next
          from += part.length
          continue
        }
      }
      return from + offsetAt(part, aim, tabSize, 0, column)
    }
    return aim === undefined ? column : to
  }
  const columnOf = ({ head }: SelectionRange) => {
    const line = text.lineAt(head)
    const start = text.lineStart(line)
    const segment = view.segmentOf(line, head - start)
    return indent(line, segment) + measure(start + view.segmentStart(line, segment), head)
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
    const start = text.lineStart(line)
    const from = start + view.segmentStart(line, segment)
    const to = view.wrapColumns ? start + view.segmentStart(line, segment + 1) : text.lineEnd(line)
    const aim = Math.max(0, aims[index]! - indent(line, segment))
    const position = measure(from, to, aim)
    // The end of a wrapped row is the start of the next one.
    return position === to && to > from && segment < lastSegment(line)
      ? moveByCharacter(text, to, -1)
      : position
  })
  return model.selection.ranges.length === aims.length ? aims : []
}
