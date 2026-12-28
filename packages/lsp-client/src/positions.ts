import type { Text } from '@salpland/code-editor/document'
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

export const rangeOf = (text: Text, from: number, to: number): Range => ({
  start: positionOf(text, from),
  end: positionOf(text, to)
})
