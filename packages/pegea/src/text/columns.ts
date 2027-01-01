import type { Text } from './text'

const isWide = (code: number) =>
  code >= 0x1100 &&
  (code <= 0x115f ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    code >= 0x1f300)

/** How many columns a character other than a tab takes up. */
export const characterColumns = (code: number): number => (isWide(code) ? 2 : 1)

/** Whether a character is the first half of one that takes two units. */
export const startsPair = (line: string, at = 0): boolean =>
  (line.charCodeAt(at) & 0xfc00) === 0xd800

/** Whether cutting the document here would separate a surrogate pair. */
export const splitsPair = (text: Text, at: number): boolean =>
  text.slice(at - 1, at + 1).codePointAt(0)! > 0xffff

/**
 * The column of an offset in a line. The characters before `from` are known to take up `column`
 * columns.
 */
export function columnAt(
  line: string,
  offset: number,
  tabSize: number,
  from = 0,
  column = 0
): number {
  for (let at = from; at < offset; at++) {
    const code = line.codePointAt(at)!
    if (code > 0xffff) at++
    column += code === 9 ? tabSize - (column % tabSize) : characterColumns(code)
  }
  return column
}

/** The offset nearest to a column, looking only at the characters from `from` to `to`. */
export function offsetAt(
  line: string,
  target: number,
  tabSize: number,
  from = 0,
  column = 0,
  to = line.length
): number {
  for (let at = from; at < to;) {
    const code = line.codePointAt(at)!
    const width = code === 9 ? tabSize - (column % tabSize) : characterColumns(code)
    if (column + width / 2 > target) return at
    column += width
    at += code > 0xffff ? 2 : 1
  }
  return to
}

let segmenter: Intl.Segmenter | undefined
export function graphemes(line: string) {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  return segmenter.segment(line)
}
