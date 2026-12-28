import { characterColumns } from '../text/columns'

const SPACE = 32
const TAB = 9

/**
 * Where a line continues on the next row when it is wider than `columns`. Prefers the end of a
 * word. Returns null for a line that fits.
 */
export function wrapLine(line: string, columns: number, tabSize: number): Int32Array | null {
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
    if (column + width > columns && !isSpace && at > start) {
      const atWord = wordStart > start
      start = atWord ? wordStart : at
      column = atWord ? column - wordColumn : 0
      wordStart = start
      wordColumn = 0
      ;(breaks ??= []).push(start)
    }
    column += width
    at += code > 0xffff ? 2 : 1
    if (isSpace) {
      wordStart = at
      wordColumn = column
    }
  }
  return breaks && Int32Array.from(breaks)
}
