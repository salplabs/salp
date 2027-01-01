import { columnAt } from '../text/columns'
import type { Text } from '../text/text'
import type { EditorView } from '../view/editorView'
import { rectangle } from '../view/input'
import { characterAt, charBeside, LETTER, moveByWord, skipKind, wordAt } from './commands'
import type { EditorModel } from './editorModel'
import { selectedBlocks } from './lineCommands'
import { isCaret, mainRange, rangeFrom, rangeTo, type Selection } from './selection'
import type { Change } from './changes'

const boundary =
  /(?<=[^\p{L}\p{M}\p{N}_])|(?=[^\p{L}\p{M}\p{N}_])|(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})|(?<=_)(?!_)|(?<!_)(?=_)/gu
/** Find the nearest inner boundary, with enough context on either side of a chunk. */
export function wordPart(text: Text, at: number, direction: -1 | 1) {
  const start = skipKind(text, at, direction, 'space')
  if (!LETTER.test(charBeside(text, start, direction))) return moveByWord(text, at, direction)
  const end = direction > 0 ? text.length : 0
  for (let pos = start; pos !== end;) {
    const next = direction > 0 ? Math.min(end, pos + 256) : Math.max(end, pos - 256)
    const from = Math.max(0, Math.min(pos, next) - 64)
    const part = text.slice(from, Math.min(text.length, Math.max(pos, next) + 64))
    boundary.lastIndex = Math.min(pos, next) - from
    let last = -1
    while (boundary.test(part)) {
      const offset = boundary.lastIndex
      if (from + offset > Math.max(pos, next)) break
      // A visible character can be a symbol and marks that count as a part of a word.
      const hit = from + (offset && characterAt(part, offset - 1)[1])
      if (direction > 0 && hit > start) return hit
      if (direction < 0 && hit < start) last = hit
      boundary.lastIndex += part.codePointAt(boundary.lastIndex)! > 65535 ? 2 : 1
    }
    if (last >= 0) return last
    pos = next
  }
  return end
}

interface Box {
  start: { line: number; column: number }
  end: { line: number; column: number }
  selection: Selection
}
const boxes = new WeakMap<EditorView, Box>()
export function box(view: EditorView, x: number, y: number) {
  const { model, tabSize } = view
  const { text, selection } = model
  let state = boxes.get(view)
  if (state?.selection !== selection) {
    const { anchor, head } = mainRange(selection)
    const corner = (at: number) => {
      const line = text.lineAt(at)
      const from = text.lineStart(line)
      return { line, column: columnAt(text.slice(from, at), at - from, tabSize) }
    }
    state = { start: corner(anchor), end: corner(head), selection }
    boxes.set(view, state)
  }
  const { end, start } = state
  end.line = Math.max(0, Math.min(text.lines - 1, view.layout.moveBy(end.line, y)))
  end.column = Math.max(0, end.column + x)
  state.selection = rectangle(view, start, end)
  model.select(state.selection)
}

export function changeCase(model: EditorModel, upper: boolean) {
  const { text } = model
  const changes: Change[] = []
  for (const range of model.selection.ranges) {
    const target = isCaret(range) ? wordAt(text, range.head) : range
    const from = Math.max(changes.at(-1)?.to ?? 0, rangeFrom(target)),
      to = rangeTo(target)
    if (to <= from) continue
    const value = text.slice(from, to)
    const result = upper ? value.toUpperCase() : value.toLowerCase()
    if (value !== result) changes.push({ from, to, insert: text.create(result) })
  }
  return !!changes.length && model.edit({ changes })
}

export function transform(model: EditorModel, mode: 'sort' | 'reverse' | 'join' | 'trim') {
  const { text, selection } = model
  const changes: Change[] = []
  const blocks =
    mode === 'trim' && selection.ranges.every(isCaret)
      ? [{ first: 0, last: text.lines - 1 }]
      : selectedBlocks(model)
  for (const { first, last } of blocks) {
    if (mode === 'trim') {
      const end = text.lineEnd(last)
      let pending = -1
      // Scan once in chunk order, including whitespace split across leaves.
      let position = text.lineStart(first)
      const empty = text.create('')
      for (const chunk of text.chunks(position, end)) {
        for (let i = 0; i < chunk.length; i++, position++) {
          const c = chunk.charCodeAt(i)
          if (c === 32 || c === 9) {
            if (pending < 0) pending = position
          } else if (pending >= 0) {
            if (c === 10) changes.push({ from: pending, to: position, insert: empty })
            pending = -1
          }
        }
      }
      if (pending >= 0) changes.push({ from: pending, to: end, insert: empty })
    } else {
      const from = text.lineStart(first)
      const to = text.lineEnd(
        mode === 'join' && first === last ? Math.min(last + 1, text.lines - 1) : last
      )
      if (first === last && mode !== 'join') continue
      const original = text.slice(from, to)
      const lines = original.split('\n')
      if (mode === 'join') {
        for (let i = 1; i < lines.length; i++) {
          lines[i - 1] = lines[i - 1]!.trimEnd()
          lines[i] = lines[i]!.trimStart()
        }
      } else {
        lines.sort()
        if (mode === 'reverse') lines.reverse()
      }
      const result = lines.join(mode === 'join' ? ' ' : '\n')
      if (result !== original) changes.push({ from, to, insert: text.create(result) })
    }
  }
  return !!changes.length && model.edit({ changes })
}
