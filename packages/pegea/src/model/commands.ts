import { graphemes } from '../text/columns'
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

/** How much of a line is searched for its indentation. */
const WINDOW = 256

const PLAIN = /^[\x20-\x7e]*$/
const SPACE = /\s/
/** A part of a word. The selectors that make a heart red or black belong to what they follow. */
export const LETTER = /(?!\p{VS})[\p{L}\p{N}\p{M}_]/u
/** What may follow and precede a pair that closes itself. */
const BEHIND_PAIR = /^[\s,;:>)}\]]?$/
const BEFORE_QUOTE = /["'`\w\\]/

/** The next position that does not split a visible character. */
export function moveByCharacter(
  text: Text,
  position: number,
  direction: -1 | 1,
  size = 64
): number {
  const nearby = charBeside(text, position, direction, size)
  const [from, to] = characterAt(nearby, direction < 0 ? nearby.length - 1 : 0)
  // At the far edge a split surrogate pair and its joiner can look like a break.
  if (to - from >= size - 2) return moveByCharacter(text, position, direction, size * 2)
  return position + direction * (to - from)
}

/** Start and end of the character at an offset, which can consist of several code points. */
export function characterAt(line: string, offset: number): [from: number, to: number] {
  if (!line[offset]) return [line.length, line.length]
  if (PLAIN.test(line.slice(offset, offset + 2))) return [offset, offset + 1]
  const { index, segment } = graphemes(line).containing(offset)!
  return [index, index + segment.length]
}

type CharKind = 'space' | 'word' | 'symbol'
const kindOf = (char: string): CharKind =>
  SPACE.test(char) ? 'space' : LETTER.test(char) ? 'word' : 'symbol'

/** Goes on to the end of a visible character that a position splits. */
function wholeCharacters(text: Text, position: number, direction: -1 | 1): number {
  const from = moveByCharacter(text, position, -1)
  const to = position && moveByCharacter(text, from, 1)
  return to <= position ? position : direction < 0 ? from : to
}

/** Skips characters of one kind, without leaving the line. */
export function skipKind(text: Text, position: number, direction: -1 | 1, kind: CharKind): number {
  for (;;) {
    const char = charBeside(text, position, direction)
    if (!char || char === '\n' || kindOf(char) !== kind)
      return wholeCharacters(text, position, direction)
    position += direction
  }
}

export const charBeside = (text: Text, position: number, direction: -1 | 1, size = 1) =>
  direction < 0
    ? text.slice(Math.max(0, position - size), position)
    : text.slice(position, Math.min(text.length, position + size))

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
    after && after !== '\n' && (LETTER.test(after) || !LETTER.test(before)) ? after : before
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
  replace: (range: SelectionRange, index: number) => Replacement,
  group?: string
): void {
  const { ranges, main } = model.selection
  const changes: Change[] = []
  let shift = 0
  let end = 0
  const carets = ranges.map((range, index) => {
    const { from = rangeFrom(range), to = rangeTo(range), insert, caret } = replace(range, index)
    // Two carets that delete towards each other must not delete the same text twice.
    const start = Math.max(from, end)
    end = Math.max(to, start)
    // Each change needs a text of its own, because its tree keeps bracket sums for one place.
    if (start !== end || insert)
      changes.push({ from: start, to: end, insert: model.text.create(insert) })
    const head = start + shift + (caret ?? insert.length)
    shift += start + insert.length - end
    return { anchor: head, head }
  })
  if (changes.length) model.edit({ changes, selection: createSelection(carets, main), group })
}

/** Find a matching closer, or search from the closing side for an opener. */
function pairedWith({ language }: EditorModel, char: string, side = 0): string {
  const { pairs = '' } = language
  for (let at = side; at < pairs.length; at += 2) if (pairs[at] === char) return pairs[at ^ 1]!
  return ''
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
    pairedWith(model, typed, 1) &&
    ranges.every(
      range =>
        isCaret(range) &&
        charBeside(text, range.head, 1) === typed &&
        charBeside(text, range.head, -1) !== '\\'
    )
  )
    return moveSelection(model, false, ({ head }) => head + 1)
  const closer = pairedWith(model, typed)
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
    const from = rangeFrom(range)
    const to = rangeTo(range)
    // Each occurrence can start in a different lexer state and needs its own bracket summary.
    changes.push({ from, to: from, insert: text.create(open) })
    changes.push({ from: to, to, insert: text.create(close) })
    const shift = index * 2 + 1
    return { anchor: range.anchor + shift, head: range.head + shift }
  })
  model.edit({ changes, selection: createSelection(inside, main) })
}

/** Deletes selections, or from each caret to where `move` leads. */
export function deleteTo(model: EditorModel, move: (position: number) => number): void {
  replaceSelections(
    model,
    range => {
      const { head } = range
      const anchor = isCaret(range) ? move(head) : range.anchor
      return { from: Math.min(head, anchor), to: Math.max(head, anchor), insert: '' }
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
      const closer = isCaret(range) && before && pairedWith(model, before)
      return !!closer && closer === charBeside(text, range.head, 1)
    })
  if (inPair)
    replaceSelections(model, ({ head }) => ({ from: head - 1, to: head + 1, insert: '' }), 'delete')
  else deleteTo(model, position => moveByCharacter(text, position, -1))
}

/** Goes back to one caret or selection. Returns whether there was something to drop. */
export function simplifySelection(model: EditorModel): boolean {
  const { ranges } = model.selection
  const main = mainRange(model.selection)
  if (ranges.length === 1 && isCaret(main)) return false
  model.select(singleSelection(ranges.length > 1 ? main.anchor : main.head, main.head))
  return true
}
