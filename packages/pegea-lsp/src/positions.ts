import type { EditorView } from '@salpland/pegea'
import type { Text } from '@salpland/pegea/document'
import type { Position, Range } from 'vscode-languageserver-protocol'

/** Both count UTF-16 units, so no text has to be read for this. */
export function positionOf(text: Text, offset: number): Position {
  const line = text.lineAt(offset)
  return { line, character: offset - text.lineStart(line) }
}

/** Positions behind the end of a line or of the text are at that end. */
export function offsetOf(text: Text, { line, character }: Position): number {
  if (line >= text.lines) return text.length
  return Math.min(text.lineStart(line) + character, text.lineEnd(line))
}

/** The position in the text at a point, or null where there is none. */
export function textAt(
  view: EditorView,
  { clientX, clientY }: Pick<MouseEvent, 'clientX' | 'clientY'>
): number | null {
  const position = view.positionAt(clientX, clientY)
  const box = view.boxOf(position)
  const isText = box && clientX <= box.left + view.charWidth && clientY <= box.bottom
  return isText && !view.gutterPartAt(clientX) ? position : null
}

export const rangeOf = (text: Text, from: number, to: number): Range => ({
  start: positionOf(text, from),
  end: positionOf(text, to)
})
