import type { Update } from '../model/document'
import type { Language } from '../language/language'
import { indentOf } from '../text/indent'
import { lowest, readPiece, rise } from '../text/reading'
import type { Text } from '../text/text'

/** Edits in longer lines are not looked at. */
const LONGEST_LINE = 1000

/**
 * Whether an edit leaves all blocks of several lines where they are: it stays within a line that
 * still closes as many blocks of the lines above it, and opens as many for those below.
 */
export function keepsBlocks({ before, after, changes }: Update, language: Language): boolean {
  const [change] = changes
  if (changes.length !== 1 || before.lines !== after.lines || change!.insert.lines > 1) return false
  const line = before.lineAt(change!.from)
  if (line !== before.lineAt(change!.to)) return false
  if (!language.findBrackets) return indentOf(before, line) === indentOf(after, line)
  const from = before.lineStart(line)
  const state = before.stateAt(from)
  if (!readLine(before, line, from, state, language)) return false
  const end = stateBehind
  const riseBefore = rise
  const lowestBefore = lowest
  return (
    readLine(after, line, from, state, language) &&
    end === stateBehind &&
    riseBefore === rise &&
    lowestBefore === lowest
  )
}

let stateBehind = 0

/** Adds up the brackets of a line that starts in `state`, unless it is too long. */
function readLine(
  text: Text,
  line: number,
  from: number,
  state: number,
  language: Language
): boolean {
  const length = text.lineEnd(line) - from
  if (length > LONGEST_LINE) return false
  const content = { from: 0, chunk: { text: text.slice(from, from + length) } }
  stateBehind = readPiece(content, 0, length, state, language)
  return true
}
