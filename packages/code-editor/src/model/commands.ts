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
  type Replacement,
  type SelectionRange
} from './selection'

/** How far around a position movement looks at a time. */
const WINDOW = 256

let segmenter: Intl.Segmenter | undefined
const PLAIN = /^[\x20-\x7e]*$/
const SPACE = /\s/
const LETTER = /[\p{L}\p{N}\p{M}_]/u
/** What may follow and precede a pair that closes itself. */
const BEHIND_PAIR = /^[\s,;:>)}\]]?$/
const BEFORE_QUOTE = /["'`\w\\]/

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

/** Start and end of the character at an offset, which can consist of several code points. */
export function characterAt(line: string, offset: number): [from: number, to: number] {
  if (offset >= line.length) return [line.length, line.length]
  if (PLAIN.test(line.slice(offset, offset + 2))) return [offset, offset + 1]
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const { index, segment } = segmenter.segment(line).containing(offset)!
  return [index, index + segment.length]
}

type CharKind = 'space' | 'word' | 'symbol'
const kindOf = (char: string): CharKind =>
  SPACE.test(char) ? 'space' : LETTER.test(char) ? 'word' : 'symbol'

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

export const charBeside = (text: Text, position: number, direction: -1 | 1) =>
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

/** What closes a character when it is typed, or an empty string. */
const closerOf = ({ language }: EditorModel, char: string): string => {
  const { pairs = '' } = language
  for (let at = 0; at < pairs.length; at += 2) if (pairs[at] === char) return pairs[at + 1]!
  return ''
}
const isCloser = ({ language }: EditorModel, char: string): boolean => {
  const { pairs = '' } = language
  for (let at = 1; at < pairs.length; at += 2) if (pairs[at] === char) return true
  return false
}

export function insertText(model: EditorModel, insert: string): void {
  replaceSelections(model, () => ({ insert }), insert.length === 1 ? 'type' : undefined)
}

/** Inserts a typed character, closing brackets and quotes and stepping over closers. */
export function typeText(model: EditorModel, typed: string, closesPairs = true): void {
  const { text } = model
  const { ranges } = model.selection
  if (typed.length !== 1 || !closesPairs) return insertText(model, typed)
  if (
    isCloser(model, typed) &&
    ranges.every(
      range =>
        isCaret(range) &&
        charBeside(text, range.head, 1) === typed &&
        charBeside(text, range.head, -1) !== '\\'
    )
  )
    return moveSelection(model, false, ({ head }) => head + 1)
  const closer = closerOf(model, typed)
  if (!closer) return insertText(model, typed)
  if (!ranges.some(isCaret)) return surround(model, typed, closer)
  const closes = ranges.every(
    ({ anchor, head }) =>
      anchor === head &&
      BEHIND_PAIR.test(charBeside(text, head, 1)) &&
      (typed !== closer || !BEFORE_QUOTE.test(charBeside(text, head, -1)))
  )
  if (!closes) return insertText(model, typed)
  replaceSelections(model, () => ({ insert: typed + closer, caret: 1 }), 'type')
}

/** Puts something around every selection and keeps them. */
function surround(model: EditorModel, open: string, close: string): void {
  const { text } = model
  const { ranges, main } = model.selection
  const changes: Change[] = []
  const inside = ranges.map((range, index) => {
    const [from, to] = [rangeFrom(range), rangeTo(range)]
    changes.push({ from, to: from, insert: text.create(open) })
    changes.push({ from: to, to, insert: text.create(close) })
    const shift = index * (open.length + close.length) + open.length
    return { anchor: range.anchor + shift, head: range.head + shift }
  })
  model.edit({ changes, selection: createSelection(inside, main) })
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

export function deleteBackward(model: EditorModel, inPairs = true): void {
  const { text } = model
  const inPair =
    inPairs &&
    model.selection.ranges.every(range => {
      const before = charBeside(text, range.head, -1)
      const closer = isCaret(range) && before && closerOf(model, before)
      return !!closer && closer === charBeside(text, range.head, 1)
    })
  if (inPair)
    replaceSelections(model, ({ head }) => ({ from: head - 1, to: head + 1, insert: '' }), 'delete')
  else deleteTo(model, position => moveByCharacter(text, position, -1))
}

/**
 * Indents or outdents the selected lines. With only carets, this inserts an indent, unless `always`
 * asks for their lines.
 */
export function indentSelection(
  model: EditorModel,
  unit: string,
  outdent: boolean,
  always = false
): void {
  const { text } = model
  const { ranges } = model.selection
  if (!outdent && !always && ranges.every(isCaret)) return insertText(model, unit)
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
