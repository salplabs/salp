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

/** The next place of some text at or after a position and before another one, or -1. */
export function findText(text: Text, wanted: string, from: number, to: number): number {
  for (let at = from; at < to; at += WINDOW) {
    const end = Math.min(to, at + WINDOW + wanted.length - 1)
    const found = text.slice(at, end).indexOf(wanted)
    if (found >= 0) return at + found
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
  const main = mainRange(selection)
  const length = rangeTo(main) - rangeFrom(main)
  if (!length || length > WINDOW) return undefined
  const wanted = text.slice(rangeFrom(main), rangeTo(main))
  const isShared = selection.ranges.every(
    range =>
      rangeTo(range) - rangeFrom(range) === length &&
      text.slice(rangeFrom(range), rangeTo(range)) === wanted
  )
  return isShared ? wanted : undefined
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
  let at = findText(text, wanted, 0, text.length)
  while (at >= 0 && ranges.length < MOST_CARETS) {
    if (at === from) main = ranges.length
    ranges.push({ anchor: at, head: at + wanted.length })
    at = findText(text, wanted, at + wanted.length, text.length)
  }
  model.select(createSelection(ranges, main))
  return true
}
