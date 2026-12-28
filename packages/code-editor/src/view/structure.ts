import type { Update } from '../model/document'
import type { Language } from '../language/language'
import { indentOf } from '../text/indent'
import { lowest, readPiece, rise } from '../text/reading'
import type { Text } from '../text/text'

/** Edits in longer lines are not looked at. */
const LONGEST_LINE = 1000

/**
 * Whether an edit leaves all blocks of several lines where they are: it stays within a line whose
 * brackets all belong together, before as well as after it.
 */
export function keepsBlocks({ before, after, changes }: Update, language: Language): boolean {
  const [change] = changes
  if (changes.length !== 1 || before.lines !== after.lines || change!.insert.lines > 1) return false
  const line = before.lineAt(change!.from)
  if (line !== before.lineAt(change!.to)) return false
  if (!language.findBrackets) return indentOf(before, line) === indentOf(after, line)
  const from = before.lineStart(line)
  const state = before.stateAt(from)
  const end = endOfWhole(before, line, from, state, language)
  return end >= 0 && end === endOfWhole(after, line, from, state, language)
}

/** The state behind a line, or -1 if it has a bracket whose other one is elsewhere. */
function endOfWhole(
  text: Text,
  line: number,
  from: number,
  state: number,
  language: Language
): number {
  const to = text.lineEnd(line)
  if (to - from > LONGEST_LINE) return -1
  const content = { from: 0, chunk: { text: text.slice(from, to) } }
  const end = readPiece(content, 0, to - from, state, language)
  return rise || lowest ? -1 : end
}
