import { graphemes } from '../model/commands'
import { characterColumns, columnAt } from '../text/columns'

/** Shared by all the rows of a line. An empty array describes fixed-width cuts. */
export type Breaks = Int32Array & { indent?: number }

const SPACE = 32
const TAB = 9

/**
 * Where a line continues on the next row when it is wider than `columns`. Prefers the end of a
 * word. Returns null for a line that fits.
 */
export function wrapLine(
  line: string,
  columns: number,
  tabSize: number,
  fixed = false
): Breaks | null {
  const cap = Math.floor(columns / 3)
  const leading = line.search(/[^ \t]/)
  const indent = Math.min(cap, columnAt(line, leading < 0 ? line.length : leading, tabSize))
  if (fixed) return Object.assign(new Int32Array(0), { indent })
  let segments: Intl.Segments | undefined
  let breaks: number[] | null = null
  let column = 0
  let start = 0
  let wordStart = 0
  let wordColumn = 0
  for (let at = 0; at < line.length;) {
    const code = line.codePointAt(at)!
    const width = code === TAB ? tabSize - (column % tabSize) : characterColumns(code)
    const isSpace = code === SPACE || code === TAB
    // Spaces at the end of a row may hang over it, so that no row starts with them.
    if (column + width > columns - (start ? indent : 0) && !isSpace && at > start) {
      const atWord = wordStart > start
      start = atWord ? wordStart : at
      column = atWord ? column - wordColumn : 0
      wordStart = start
      wordColumn = 0
      ;(breaks ??= []).push(start)
    }
    column += width
    at +=
      code >= 128 || line.charCodeAt(at + 1) >= 128
        ? (segments ??= graphemes(line)).containing(at)!.segment.length
        : 1
    if (isSpace) {
      wordStart = at
      wordColumn = column
    }
  }
  return breaks && Object.assign(Int32Array.from(breaks), { indent })
}
