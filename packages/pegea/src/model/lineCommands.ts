import type { Text } from '../text/text'
import type { Change } from './changes'
import { insertText, moveByCharacter } from './commands'
import type { EditorModel } from './editorModel'
import { indentAt, indentOfLine, type Indentation } from './newline'
import {
  clampSelection,
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  type SelectionRange
} from './selection'

/** Neighbouring lines that carets or selections touch. */
interface LineBlock {
  readonly first: number
  last: number
  /** Which selections are in it. */
  readonly ranges: SelectionRange[]
}

/** Lines longer than this are not read to their end. */
const LONGEST_PREFIX = 10_000

export function selectedBlocks({ text, selection }: EditorModel): LineBlock[] {
  const blocks: LineBlock[] = []
  for (const range of selection.ranges) {
    const first = text.lineAt(rangeFrom(range))
    let last = text.lineAt(rangeTo(range))
    // A selection that ends at a line start does not include that line.
    if (last > first && text.lineStart(last) === rangeTo(range)) last--
    const block = blocks.at(-1)
    if (block && first <= block.last + 1) {
      block.last = Math.max(block.last, last)
      block.ranges.push(range)
    } else blocks.push({ first, last, ranges: [range] })
  }
  return blocks
}

const shifted = (range: SelectionRange, by: number): SelectionRange => ({
  anchor: range.anchor + by,
  head: range.head + by
})

/** Swaps the selected lines with the one above or below them. */
export function moveLines(model: EditorModel, direction: -1 | 1): boolean {
  const { text } = model
  const changes: Change[] = []
  const ranges: SelectionRange[] = []
  for (const { first, last, ranges: inside } of selectedBlocks(model)) {
    const other = direction < 0 ? first - 1 : last + 1
    if (other < 0 || other >= text.lines) {
      ranges.push(...inside)
      continue
    }
    const { from, to } = text.line(other)
    const line = text.cut(from, to)
    const newline = text.create('\n')
    if (direction < 0) {
      const end = text.lineEnd(last)
      changes.push(
        { from, to: to + 1, insert: text.create('') },
        { from: end, to: end, insert: newline.append(line) }
      )
    } else {
      const start = text.lineStart(first)
      changes.push(
        { from: start, to: start, insert: line.append(newline) },
        { from: from - 1, to, insert: text.create('') }
      )
    }
    const by = (to - from + 1) * direction
    ranges.push(...inside.map(range => shifted(range, by)))
  }
  if (!changes.length) return false
  return model.edit({
    changes,
    selection: clampSelection({ ranges, main: model.selection.main }, text.length)
  })
}

/** Repeats the selected lines above or below themselves. The selection stays on the copy. */
export function copyLines(model: EditorModel, direction: -1 | 1): boolean {
  const { text } = model
  const changes: Change[] = []
  const ranges: SelectionRange[] = []
  let shift = 0
  for (const { first, last, ranges: inside } of selectedBlocks(model)) {
    const from = text.lineStart(first)
    const to = text.lineEnd(last)
    const copy = text.create('\n').append(text.cut(from, to))
    changes.push({ from: to, to, insert: copy })
    ranges.push(...inside.map(range => shifted(range, shift + (direction > 0 ? copy.length : 0))))
    shift += copy.length
  }
  return model.edit({ changes, selection: createSelection(ranges, model.selection.main) })
}

export function deleteLines(model: EditorModel): boolean {
  const { text } = model
  const changes: Change[] = []
  const ranges: SelectionRange[] = []
  let removed = 0
  for (const { first, last, ranges: inside } of selectedBlocks(model)) {
    const from = text.lineStart(first)
    const to = text.lineEnd(last)
    const isLast = last + 1 === text.lines
    const start = isLast && first > 0 ? from - 1 : from
    const end = isLast ? to : to + 1
    changes.push({ from: start, to: end, insert: text.create('') })
    // The caret keeps its column on the line that takes the place of the deleted ones.
    const column = inside[0]!.head - text.lineStart(text.lineAt(inside[0]!.head))
    const next = isLast ? first - 1 : last + 1
    const lineFrom = next < 0 ? 0 : text.lineStart(next)
    const length = next < 0 ? 0 : text.lineEnd(next) - lineFrom
    if (!isLast) removed += end - start
    const head = Math.max(0, lineFrom - removed + Math.min(column, length))
    if (isLast) removed += end - start
    ranges.push({ anchor: head, head })
  }
  return model.edit({ changes, selection: createSelection(ranges, 0) })
}

/** Extends the selections to whole lines, and by one more line if they are already. */
export function selectLines(model: EditorModel): boolean {
  const { text, selection } = model
  model.select(
    createSelection(
      selection.ranges.map(range => ({
        anchor: text.lineStart(text.lineAt(rangeFrom(range))),
        head: Math.min(text.length, text.lineEnd(text.lineAt(rangeTo(range))) + 1)
      })),
      selection.main
    )
  )
  return true
}

/** Puts a caret at the end of every selected line. */
export function caretsAtLineEnds(model: EditorModel): boolean {
  const { text, selection } = model
  const carets: SelectionRange[] = []
  for (const range of selection.ranges) {
    if (isCaret(range)) carets.push(range)
    else
      for (let line = text.lineAt(rangeFrom(range)); line <= text.lineAt(rangeTo(range)); line++) {
        const head = text.lineEnd(line)
        carets.push({ anchor: head, head })
      }
  }
  if (carets.length < 2) return false
  model.select(createSelection(carets, carets.length - 1))
  return true
}

/**
 * Indents or outdents the selected lines. With only carets, this inserts an indent, unless `always`
 * asks for their lines.
 */
export function indentSelection(
  model: EditorModel,
  { unit, tabSize }: Indentation,
  outdent: boolean,
  always = false
): void {
  const { text, selection } = model
  if (!outdent && !always && selection.ranges.every(isCaret)) return insertText(model, unit)
  const changes: Change[] = []
  const most = unit === '\t' ? tabSize : unit.length
  for (const { first, last } of selectedBlocks(model))
    for (let line = first; line <= last; line++) {
      const { from, to } = text.line(line)
      const start = text.slice(from, Math.min(to, from + most))
      const width = start[0] === '\t' ? 1 : /^ */.exec(start)![0].length
      if (outdent ? width : start)
        changes.push({
          from,
          to: outdent ? from + width : from,
          insert: text.create(outdent ? '' : unit)
        })
    }
  model.edit({ changes })
}

/** Adds, removes or toggles line comments. A block comment stands in for languages without them. */
export function commentLines(model: EditorModel, mode: 'add' | 'remove' | 'toggle'): boolean {
  const { text, language } = model
  const { lineComment } = language
  if (!lineComment) return mode !== 'remove' && commentBlocks(model)
  const lines: { from: number; indent: number; isComment: boolean; hasSpace: boolean }[] = []
  let shallowest = Infinity
  let areComments = true
  for (const { first, last } of selectedBlocks(model))
    for (let line = first; line <= last; line++) {
      const { from, to } = text.line(line)
      const start = text.slice(from, Math.min(to, from + LONGEST_PREFIX))
      const indent = start.search(/\S/)
      // Empty lines stay empty, unless there is nothing else.
      if (indent < 0 && (first !== last || mode === 'remove')) continue
      const column = Math.max(0, indent < 0 ? start.length : indent)
      const isComment = start.startsWith(lineComment, column)
      areComments &&= isComment
      shallowest = Math.min(shallowest, column)
      lines.push({
        from,
        indent: column,
        isComment,
        hasSpace: start[column + lineComment.length] === ' '
      })
    }
  const removes = mode === 'remove' || (mode === 'toggle' && areComments)
  const changes: Change[] = []
  for (const { from, indent, isComment, hasSpace } of lines)
    if (removes) {
      const start = from + indent
      if (isComment)
        changes.push({
          from: start,
          to: start + lineComment.length + +hasSpace,
          insert: text.create('')
        })
    } else {
      const start = from + shallowest
      changes.push({ from: start, to: start, insert: text.create(`${lineComment} `) })
    }
  return changes.length > 0 && editAround(model, changes)
}

/** Edits so that carets at a changed place end up behind what was inserted. */
function editAround(model: EditorModel, changes: Change[]): boolean {
  const move = (position: number) => {
    let shift = 0
    for (const { from, to, insert } of changes) {
      if (from > position) break
      if (position < to) return from + shift + insert.length
      shift += insert.length - (to - from)
    }
    return position + shift
  }
  return model.edit({
    changes,
    selection: createSelection(
      model.selection.ranges.map(({ anchor, head }) => ({
        anchor: move(anchor),
        head: move(head)
      })),
      model.selection.main
    )
  })
}

/** Turns every selection into a comment, or back. Without one, this is about the whole line. */
export function commentBlocks(model: EditorModel): boolean {
  const { text, language } = model
  if (!language.blockComment) return false
  const [open, close] = language.blockComment
  const parts: { from: number; to: number }[] = []
  for (const range of model.selection.ranges) {
    let from = rangeFrom(range)
    let to = rangeTo(range)
    if (from === to) {
      const line = text.line(text.lineAt(from))
      to = line.to
      const start = text.slice(line.from, Math.min(to, line.from + LONGEST_PREFIX))
      from = line.from + /^\s*/.exec(start)![0].length
    }
    // Several carets can be in one line.
    const last = parts.at(-1)
    if (last && (from < last.to || from === last.from)) {
      last.from = Math.min(last.from, from)
      last.to = Math.max(last.to, to)
    } else parts.push({ from, to })
  }
  const around = parts.map(({ from, to }) => {
    // The markers can be inside the selection, or right around it.
    for (const outside of [0, open.length + 1, open.length]) {
      const start = from - outside
      const end = to + (outside ? close.length + outside - open.length : 0)
      if (start < 0 || end > text.length || end - start < open.length + close.length) continue
      const isComment =
        text.slice(start, start + open.length) === open &&
        text.slice(end - close.length, end) === close
      if (!isComment) continue
      const before = text.slice(start + open.length, start + open.length + 1) === ' '
      const after = text.slice(end - close.length - 1, end - close.length) === ' '
      const isLong = end - start > open.length + close.length + 1
      return { start, end, before: +(before && isLong), after: +(after && isLong) }
    }
    return undefined
  })
  const changes: Change[] = []
  if (around.every(found => found !== undefined))
    for (const { start, end, before, after } of around)
      changes.push(
        { from: start, to: start + open.length + before, insert: text.create('') },
        { from: end - close.length - after, to: end, insert: text.create('') }
      )
  else
    for (const { from, to } of parts)
      changes.push(
        { from, to: from, insert: text.create(`${open} `) },
        { from: to, to, insert: text.create(` ${close}`) }
      )
  return model.edit({ changes })
}

/** Inserts a line break behind the caret. */
export function splitLine(model: EditorModel): void {
  const { ranges, main } = model.selection
  insertText(model, '\n')
  if (ranges.every(isCaret))
    model.select(
      createSelection(
        model.selection.ranges.map(range => shifted(range, -1)),
        main
      )
    )
}

/** Swaps the characters on both sides of the caret. */
export function transposeCharacters(model: EditorModel): boolean {
  const { text } = model
  const { head } = mainRange(model.selection)
  const { from, to } = text.line(text.lineAt(head))
  if (to - from < 2 || head === from) return false
  const middle = head === to ? moveByCharacter(text, head, -1) : head
  const start = moveByCharacter(text, middle, -1)
  const end = moveByCharacter(text, middle, 1)
  return model.edit({
    changes: [
      {
        from: start,
        to: end,
        insert: text.create(text.slice(middle, end) + text.slice(start, middle))
      }
    ],
    selection: { ranges: [{ anchor: end, head: end }], main: 0 }
  })
}

/** The bracket next to a position, and the one that it belongs to, or -1 if that is behind `end`. */
export function bracketPair(
  text: Text,
  position: number,
  end = text.length
): { readonly from: number; readonly to: number } | undefined {
  for (const at of [position - 1, position]) {
    if (at < 0 || at >= text.length || !'{}[]()'.includes(text.slice(at, at + 1))) continue
    if (text.openerBefore(at + 1) === at)
      return { from: at, to: text.closerAfter(at + 1, Math.max(at + 1, end)) }
    if (text.closerAfter(at, at + 1) === at) return { from: at, to: text.openerBefore(at) }
  }
  return undefined
}

/** Each distinct line receives one new line. Undo restores every original selection. */
export function insertLine(model: EditorModel, indentation: Indentation, above: boolean): boolean {
  const { text, selection, language } = model
  const changes: Change[] = []
  const ranges: SelectionRange[] = []
  let last = -1,
    shift = 0,
    main = 0
  for (const range of selection.ranges) {
    const line = text.lineAt(range.head)
    if (line !== last) {
      last = line
      const at = above ? text.lineStart(line) : text.lineEnd(line)
      const indent = above
        ? indentOfLine(text, at, indentation)
        : indentAt(text, at, indentation, !!language.findBrackets)
      const insert = text.create(above ? indent + '\n' : '\n' + indent)
      changes.push({ from: at, to: at, insert })
      shift += insert.length
      const head = at + shift - Number(above)
      ranges.push({ head, anchor: head })
    }
    if (range === mainRange(selection)) main = ranges.length - 1
  }
  return model.edit({ changes, selection: { ranges, main } })
}
