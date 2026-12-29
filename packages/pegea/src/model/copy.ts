import { replaceSelections } from './commands'
import type { EditorModel } from './editorModel'
import { isCaret, rangeFrom, rangeTo } from './selection'

/** Larger copies would not fit a string in every browser. */
const LARGEST_COPY = 1 << 28

/** What is copied, and the parts of the text it comes from, one per selection. */
export interface Copy {
  readonly text: string
  readonly parts: readonly { readonly from: number; readonly to: number }[]
}

/** What was copied last, if that was whole lines because nothing was selected. */
let copiedLines: string | undefined

/** The selected text, each selection on lines of its own. A caret stands for its whole line. */
export function copySelection({ text, selection }: EditorModel): Copy | null {
  const parts: { from: number; to: number }[] = []
  let size = 0
  for (const range of selection.ranges) {
    let from = rangeFrom(range)
    let to = rangeTo(range)
    if (from === to) {
      const line = text.line(text.lineAt(from))
      from = line.from
      to = Math.min(line.to + 1, text.length)
    }
    size += to - from
    parts.push({ from, to })
  }
  if (size > LARGEST_COPY) return null
  let copied = ''
  parts.forEach(({ from, to }, index) => {
    // A previous part already supplied the newline for an empty last line.
    if (index && from === to) return
    const part = text.slice(from, to)
    copied += part
    if ((parts[index + 1] || isCaret(selection.ranges[index]!)) && !part.endsWith('\n'))
      copied += '\n'
  })
  // Joined and cut again it is a text of its own. A part of the file would keep all of it in memory.
  copiedLines = selection.ranges.every(isCaret) ? ` ${copied}`.slice(1) : undefined
  return { text: copied, parts }
}

/**
 * Inserts text from the clipboard. If it has a line for every caret, each gets its own. Lines that
 * were copied as a whole go above those of the carets.
 */
export function pasteText(model: EditorModel, pasted: string): void {
  const { text, selection } = model
  const { ranges } = selection
  const insert = pasted.replace(/\r\n?/g, '\n')
  const lines = ranges.length > 1 ? insert.replace(/\n$/, '').split('\n') : []
  const starts = ranges.map(({ head }) => text.lineStart(text.lineAt(head)))
  const isAbove =
    insert === copiedLines && ranges.every(isCaret) && new Set(starts).size === starts.length
  replaceSelections(model, (range, index) => {
    const { head } = range
    const from = starts[index]!
    const line = lines.length === ranges.length ? lines[index]! + (isAbove ? '\n' : '') : insert
    if (!isAbove && line.includes('\n')) {
      const at = rangeFrom(range)
      const start = text.lineStart(text.lineAt(at))
      if (at > start && at - start < 10000) {
        const prefix = text.slice(start, at)
        if (!prefix.trim()) {
          const indent = /^[ \t]*/.exec(line)![0]
          const body = line.slice(indent.length)
          return {
            insert: body.replace(
              /\n([ \t]*)(?=\S)/g,
              (_, space: string) =>
                '\n' + prefix + (space.startsWith(indent) ? space.slice(indent.length) : space)
            )
          }
        }
      }
    }
    return isAbove
      ? { from, to: from, insert: line, caret: line.length + head - from }
      : { insert: line }
  })
}
