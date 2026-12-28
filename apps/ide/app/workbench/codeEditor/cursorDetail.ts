import type { EditorModel } from '@salpland/code-editor'
import { isCaret, mainRange, rangeFrom, rangeTo } from '@salpland/code-editor/document'

/** Where the cursor is, or how much is selected, so the header says what Cut and Copy take. */
export function cursorDetail({ text, selection }: Pick<EditorModel, 'text' | 'selection'>): string {
  const { ranges } = selection
  if (ranges.length > 1) return `${ranges.length} selections`
  const main = mainRange(selection)
  const from = rangeFrom(main)
  const to = rangeTo(main)
  if (isCaret(main)) {
    const line = text.lineAt(from)
    // Worded like the status bar's cursor position.
    return `Ln ${line + 1}, Col ${from - text.lineStart(line) + 1}`
  }
  const lines = text.lineAt(to) - text.lineAt(from) + 1
  return lines > 1 ? `${lines} lines selected` : `${to - from} characters selected`
}
