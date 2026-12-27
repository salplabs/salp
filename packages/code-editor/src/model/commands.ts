import type { Text } from '../text/text'
import type { Change } from './changes'
import type { EditorModel } from './editorModel'
import {
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  singleSelection,
  type SelectionRange
} from './selection'

/** How far around a position movement looks at a time. */
const WINDOW = 256
/** In longer lines, a character counts as one column, so that finding a column stays fast. */
const LONGEST_MEASURED_LINE = 4096

let segmenter: Intl.Segmenter | undefined
const PLAIN = /^[\x20-\x7e]*$/

/** The next position that does not split a visible character. */
export function moveByCharacter(text: Text, position: number, direction: -1 | 1): number {
  if (direction < 0 ? position === 0 : position === text.length) return position
  const from = direction < 0 ? Math.max(0, position - 64) : position
  const nearby = text.slice(from, direction < 0 ? position : Math.min(text.length, position + 64))
  const char = direction < 0 ? nearby.at(-1)! : nearby[0]!
  if (char === '\n' || PLAIN.test(direction < 0 ? nearby.slice(-2) : nearby.slice(0, 2)))
    return position + direction
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const segments = [...segmenter.segment(nearby)]
  const { length } = segments.at(direction < 0 ? -1 : 0)!.segment
  return position + direction * length
}

/** The closest offset in a line that does not split a visible character. */
export function snapToCharacter(line: string, offset: number): number {
  if (PLAIN.test(line.slice(Math.max(0, offset - 1), offset + 1))) return offset
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const character = segmenter.segment(line).containing(offset)
  if (!character) return offset
  const { index, segment } = character
  return offset - index < segment.length / 2 ? index : index + segment.length
}

type CharKind = 'space' | 'word' | 'symbol'
const kindOf = (char: string): CharKind =>
  /\s/.test(char) ? 'space' : /[\p{L}\p{N}\p{M}_]/u.test(char) ? 'word' : 'symbol'

/** Skips characters of one kind, without leaving the line. */
function skipKind(text: Text, position: number, direction: -1 | 1, kind: CharKind): number {
  while (true) {
    const from = direction < 0 ? Math.max(0, position - WINDOW) : position
    const nearby = text.slice(
      from,
      direction < 0 ? position : Math.min(text.length, position + WINDOW)
    )
    for (let index = 0; index < nearby.length; index++) {
      const char = nearby[direction < 0 ? nearby.length - 1 - index : index]!
      if (char === '\n' || kindOf(char) !== kind) return position + direction * index
    }
    if (nearby.length < WINDOW) return position + direction * nearby.length
    position += direction * WINDOW
  }
}

const charBeside = (text: Text, position: number, direction: -1 | 1) =>
  direction < 0
    ? text.slice(Math.max(0, position - 1), position)
    : text.slice(position, Math.min(text.length, position + 1))

export function moveByWord(text: Text, position: number, direction: -1 | 1): number {
  if (charBeside(text, position, direction) === '\n') return position + direction
  const start = skipKind(text, position, direction, 'space')
  const char = charBeside(text, start, direction)
  return !char || char === '\n' ? start : skipKind(text, start, direction, kindOf(char))
}

export function wordAt(text: Text, position: number): SelectionRange {
  const after = charBeside(text, position, 1)
  const before = charBeside(text, position, -1)
  const char =
    after && after !== '\n' && (kindOf(after) === 'word' || !before || kindOf(before) !== 'word')
      ? after
      : before
  if (!char || char === '\n') return { anchor: position, head: position }
  const kind = kindOf(char)
  return { anchor: skipKind(text, position, -1, kind), head: skipKind(text, position, 1, kind) }
}

const isWide = (code: number) =>
  code >= 0x1100 &&
  (code <= 0x115f ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    code >= 0x1f300)

/** Visual width of the characters before `offset`, in columns. */
export function columnAt(line: string, offset: number, tabSize: number): number {
  let column = 0
  for (let at = 0; at < offset; at++) {
    const code = line.codePointAt(at)!
    if (code > 0xffff) at++
    column += code === 9 ? tabSize - (column % tabSize) : isWide(code) ? 2 : 1
  }
  return column
}

/** The offset nearest to a visual column. */
export function offsetAt(line: string, target: number, tabSize: number): number {
  let column = 0
  for (let at = 0; at < line.length;) {
    const code = line.codePointAt(at)!
    const width = code === 9 ? tabSize - (column % tabSize) : isWide(code) ? 2 : 1
    if (column + width / 2 > target) return at
    column += width
    at += code > 0xffff ? 2 : 1
  }
  return line.length
}

function columnOf(text: Text, position: number, tabSize: number): number {
  const { from, to } = text.line(text.lineAt(position))
  return to - from > LONGEST_MEASURED_LINE
    ? position - from
    : columnAt(text.slice(from, position), position - from, tabSize)
}

function positionAt(text: Text, line: number, column: number, tabSize: number): number {
  const { from, to } = text.line(line)
  return to - from > LONGEST_MEASURED_LINE
    ? Math.min(to, from + column)
    : from + offsetAt(text.slice(from, to), column, tabSize)
}

type Move = (range: SelectionRange, index: number) => number

/** Moves every caret, or the end of every selection. */
export function moveSelection(model: EditorModel, extend: boolean, move: Move): void {
  const { ranges, main } = model.selection
  model.select(
    createSelection(
      ranges.map((range, index) => {
        const head = move(range, index)
        return { anchor: extend ? range.anchor : head, head }
      }),
      main
    )
  )
}

/**
 * Moves by whole lines and returns the columns the carets aim for. Passing them to the next
 * vertical move keeps the column across shorter lines.
 */
export function moveByLines(
  model: EditorModel,
  lines: number,
  extend: boolean,
  tabSize: number,
  goals?: readonly number[]
): readonly number[] {
  const { text } = model
  const { ranges } = model.selection
  const aims =
    goals?.length === ranges.length
      ? goals
      : ranges.map(range => columnOf(text, range.head, tabSize))
  moveSelection(model, extend, (range, index) => {
    const line = text.lineAt(range.head) + lines
    if (line < 0) return 0
    if (line >= text.lines) return text.length
    return positionAt(text, line, aims[index]!, tabSize)
  })
  return model.selection.ranges.length === aims.length ? aims : []
}

/** The first character after the indentation, or the line start when already there. */
export function lineStartFrom(text: Text, position: number): number {
  const { from, to } = text.line(text.lineAt(position))
  const indented = from + /^[ \t]*/.exec(text.slice(from, Math.min(to, from + WINDOW)))![0].length
  return position === indented ? from : indented
}

export const lineEndFrom = (text: Text, position: number) => text.line(text.lineAt(position)).to

export function selectAll(model: EditorModel): void {
  model.select(singleSelection(0, model.text.length))
}

/** The part a caret or selection is replaced with, and where the caret goes inside it. */
interface Replacement {
  readonly from?: number
  readonly to?: number
  readonly insert: string
  readonly caret?: number
}

/** Replaces every selection at once and leaves a caret in each. */
export function replaceSelections(
  model: EditorModel,
  replace: (range: SelectionRange) => Replacement,
  group?: string
): void {
  const changes: Change[] = []
  const carets: SelectionRange[] = []
  const { ranges, main } = model.selection
  let shift = 0
  let end = 0
  for (const range of ranges) {
    const { from = rangeFrom(range), to = rangeTo(range), insert, caret } = replace(range)
    // Two carets that delete towards each other must not delete the same text twice.
    const start = Math.max(from, end)
    end = Math.max(to, start)
    if (start !== end || insert)
      changes.push({ from: start, to: end, insert: model.text.create(insert) })
    const head = start + shift + (caret ?? insert.length)
    carets.push({ anchor: head, head })
    shift += insert.length - (end - start)
  }
  if (changes.length) model.edit({ changes, selection: createSelection(carets, main), group })
}

const CLOSERS: Record<string, string> = { '{': '}', '[': ']', '"': '"' }

export function insertText(model: EditorModel, insert: string): void {
  replaceSelections(model, () => ({ insert }), insert.length === 1 ? 'type' : undefined)
}

/** Inserts a typed character, closing brackets and quotes and stepping over closers. */
export function typeText(model: EditorModel, typed: string): void {
  const { text } = model
  const { ranges } = model.selection
  if (typed.length !== 1 || !ranges.every(isCaret)) return insertText(model, typed)
  if (
    '}]"'.includes(typed) &&
    ranges.every(
      ({ head }) => charBeside(text, head, 1) === typed && charBeside(text, head, -1) !== '\\'
    )
  )
    return moveSelection(model, false, ({ head }) => head + 1)
  const closer = CLOSERS[typed]
  const closes =
    closer &&
    ranges.every(
      ({ head }) =>
        /^[\s,}\]:]?$/.test(charBeside(text, head, 1)) &&
        (typed !== '"' || !/["\w\\]/.test(charBeside(text, head, -1)))
    )
  if (!closes) return insertText(model, typed)
  replaceSelections(model, () => ({ insert: typed + closer, caret: 1 }), 'type')
}

/** Starts a line with the same indentation, one level deeper inside a bracket. */
export function insertNewline(model: EditorModel, indentUnit: string): void {
  const { text } = model
  replaceSelections(model, range => {
    const from = rangeFrom(range)
    const { from: lineFrom } = text.line(text.lineAt(from))
    const indent = /^[ \t]*/.exec(text.slice(lineFrom, Math.min(from, lineFrom + WINDOW)))![0]
    const opener = charBeside(text, from, -1)
    if (opener !== '{' && opener !== '[') return { insert: `\n${indent}` }
    const inner = `\n${indent}${indentUnit}`
    return charBeside(text, rangeTo(range), 1) === CLOSERS[opener]
      ? { insert: `${inner}\n${indent}`, caret: inner.length }
      : { insert: inner }
  })
}

/** Deletes selections, or from each caret to where `move` leads. */
export function deleteTo(model: EditorModel, move: (position: number) => number): void {
  replaceSelections(
    model,
    range => {
      if (!isCaret(range)) return { insert: '' }
      const target = move(range.head)
      return {
        from: Math.min(range.head, target),
        to: Math.max(range.head, target),
        insert: ''
      }
    },
    'delete'
  )
}

export function deleteBackward(model: EditorModel): void {
  const { text } = model
  const inPair = model.selection.ranges.every(range => {
    const before = charBeside(text, range.head, -1)
    return isCaret(range) && before && CLOSERS[before] === charBeside(text, range.head, 1)
  })
  if (inPair)
    replaceSelections(model, ({ head }) => ({ from: head - 1, to: head + 1, insert: '' }), 'delete')
  else deleteTo(model, position => moveByCharacter(text, position, -1))
}

/** Indents or outdents the selected lines. With only carets, Tab inserts an indent. */
export function indentSelection(model: EditorModel, unit: string, outdent: boolean): void {
  const { text } = model
  const { ranges } = model.selection
  if (!outdent && ranges.every(isCaret)) return insertText(model, unit)
  const changes: Change[] = []
  let next = 0
  for (const range of ranges) {
    const last = text.lineAt(rangeTo(range))
    for (let line = Math.max(next, text.lineAt(rangeFrom(range))); line <= last; line++) {
      const { from, to } = text.line(line)
      // A selection that ends at a line start does not include that line.
      if (!isCaret(range) && from === rangeTo(range)) break
      if (outdent) {
        const start = text.slice(from, Math.min(to, from + unit.length))
        const width = start.startsWith('\t') ? 1 : /^ */.exec(start)![0].length
        if (width) changes.push({ from, to: from + width, insert: text.create('') })
      } else if (to > from) changes.push({ from, to: from, insert: text.create(unit) })
      next = line + 1
    }
  }
  if (changes.length) model.edit({ changes })
}

/** Goes back to one caret or selection. Returns whether there was something to drop. */
export function simplifySelection(model: EditorModel): boolean {
  const { ranges } = model.selection
  const main = mainRange(model.selection)
  if (ranges.length > 1) model.select({ ranges: [main], main: 0 })
  else if (!isCaret(main)) model.select(singleSelection(main.head))
  else return false
  return true
}
