import type { Text } from '../text/text'
import { wordAt } from './commands'
import type { EditorModel } from './editorModel'
import {
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  type SelectionRange
} from './selection'

/** Characters that are read at a time. */
const WINDOW = 1 << 16
/** More carets than this are of no use, but would slow every key down. */
const MOST_CARETS = 10_000

/** Finds the first match, or visits non-overlapping matches until the visitor stops. */
export function findText(
  text: Text,
  wanted: string,
  from: number,
  to: number,
  visit?: (anchor: number, head: number) => boolean
): number {
  while (from < to && from + wanted.length <= to) {
    // Include matches starting in this window even when they end in the next.
    const chunk = text.slice(from, Math.min(to, from + WINDOW + wanted.length - 1))
    let next = from
    for (;;) {
      const match = chunk.indexOf(wanted, next - from)
      if (match < 0) break
      const anchor = from + match
      next = anchor + wanted.length
      if (!wanted || !visit || visit(anchor, next)) return anchor
    }
    from = Math.max(from + WINDOW, next)
  }
  return -1
}

/** Selects the word at every caret. Returns whether there was a caret to do this for. */
function selectWords(model: EditorModel): boolean {
  const { ranges, main } = model.selection
  if (!ranges.some(isCaret)) return false
  model.select(
    createSelection(
      ranges.map(range => {
        if (!isCaret(range)) return range
        const word = wordAt(model.text, range.head)
        // White space is no word.
        return model.text.slice(word.anchor, word.anchor + 1).trim() ? word : range
      }),
      main
    )
  )
  return true
}

/** Whether every selection has the same text, which is what is looked for. */
function selectedText({ text, selection }: EditorModel): string | undefined {
  let wanted: string | undefined
  for (const range of selection.ranges) {
    const from = rangeFrom(range)
    const to = rangeTo(range)
    const length = to - from
    if (!length || length > WINDOW || (wanted && length !== wanted.length)) return undefined
    const value = text.slice(from, to)
    if (wanted && wanted !== value) return undefined
    wanted = value
  }
  return wanted
}

/** Adds the next place with the same text to the selection. */
export function selectNextOccurrence(model: EditorModel, skip = false): boolean {
  if (selectWords(model)) return true
  const wanted = selectedText(model)
  if (!wanted) return false
  const { text, selection } = model
  const { ranges } = selection
  // Search disjoint gaps once in circular order, starting just behind the main range.
  let found = -1
  for (let i = selection.main; i < selection.main + ranges.length; i++) {
    const index = i % ranges.length
    const start = rangeTo(ranges[index]!)
    const next = ranges[index + 1]
    found = findText(text, wanted, start, next ? rangeFrom(next) : text.length)
    if (found < 0 && !next) found = findText(text, wanted, 0, rangeFrom(ranges[0]!))
    if (found >= 0) break
  }
  if (found < 0) return false
  const range = { anchor: found, head: found + wanted.length }
  const kept = skip ? ranges.toSpliced(selection.main, 1) : ranges
  model.select(createSelection([...kept, range], kept.length))
  return true
}

export function selectAllOccurrences(model: EditorModel): boolean {
  selectWords(model)
  const { text, selection } = model
  const wanted = selectedText(model)
  if (!wanted) return false
  const from = rangeFrom(mainRange(selection))
  const ranges: SelectionRange[] = []
  let main = 0
  findText(text, wanted, 0, text.length, (anchor, head) => {
    if (anchor === from) main = ranges.length
    return ranges.push({ anchor, head }) === MOST_CARETS
  })
  // Matches are already sorted and disjoint.
  model.select({ ranges, main })
  return true
}
