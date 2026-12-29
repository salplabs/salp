import type { Update } from '../model/document'
import type { Language } from '../language/language'
import { indentOf } from '../text/indent'
import { lowest, readString, rise } from '../text/reading'

/** Larger edits are not looked at. */
const LIMIT = 1000

/**
 * Whether an edit leaves all blocks of several lines where they are: it stays within a line that
 * still closes as many blocks of the lines above it, and opens as many for those below.
 */
export function keepsBlocks({ before, after, changes }: Update, language: Language): boolean {
  if (changes.length !== 1 || before.lines !== after.lines) return false
  const { from, to, insert } = changes[0]!
  if (insert.lines > 1) return false
  if (!language.findBrackets) {
    const line = before.lineAt(from)
    return indentOf(before, line) === indentOf(after, line)
  }
  // With a transition summary the state is sufficient at any cut. Other
  // lexers (e.g. JS slash disambiguation) can look back within the line.
  const line = language.scan ? -1 : before.lineAt(from)
  const start = line < 0 ? from : before.lineStart(line)
  const end = line < 0 ? to : before.lineEnd(line)
  const next = end + after.length - before.length
  if (Math.max(end, next) - start > LIMIT) return false
  const state = before.stateAt(start)
  const old = readString(before.slice(start, end), state, language)
  const up = rise,
    low = lowest
  return (
    readString(after.slice(start, next), state, language) === old && up === rise && low === lowest
  )
}
