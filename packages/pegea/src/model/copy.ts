import type { EditorModel } from './editorModel'
import { isCaret, rangeFrom, rangeTo } from './selection'

/** Larger copies would not fit a string in every browser. */
const LARGEST_COPY = 1 << 28

/** What is copied, and the parts of the text it comes from, one per selection. */
export interface Copy {
  readonly text: string
  readonly parts: readonly { readonly from: number; readonly to: number }[]
}

/** The selected text, each selection on lines of its own. A caret stands for its whole line. */
export function copySelection({ text, selection }: EditorModel): Copy | null {
  const parts: { from: number; to: number }[] = []
  let size = 0
  for (const range of selection.ranges) {
    let from = rangeFrom(range)
    let to = rangeTo(range)
    if (isCaret(range)) {
      const line = text.line(text.lineAt(range.head))
      from = line.from
      to = Math.min(line.to + 1, text.length)
    }
    size += to - from
    parts.push({ from, to })
  }
  if (size > LARGEST_COPY) return null
  let copied = ''
  parts.forEach(({ from, to }, index) => {
    if (copied && !copied.endsWith('\n')) copied += '\n'
    copied += text.slice(from, to)
    if (isCaret(selection.ranges[index]!) && !copied.endsWith('\n')) copied += '\n'
  })
  return { text: copied, parts }
}
