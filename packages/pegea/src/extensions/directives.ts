import { FUNCTION, KEYWORD, NUMBER, OPERATOR, PROPERTY, STRING } from '../language/tokens'
import { MarkBuffer, MarkSet } from '../marks/markSet'
import type { Text } from '../text/text'
import type { EditorView } from '../view/editorView'

/** No comment with directives is longer than this. */
const LONGEST = 1 << 16

const NAME = /[\w:-]*/y
const WORD = /[^\s=,>)]+/y
const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

const enum Mode {
  Prose,
  /** Behind a name, which options or an argument can follow. */
  Name,
  Option,
  Value,
  Argument
}

/**
 * Colors directives like `@import<array=concat>("./base.json")`, which only the first comment of
 * a file can have. Reads it again when an edit touches it, and nothing otherwise.
 */
export function showDirectives(view: EditorView): () => void {
  const colors = new MarkSet()
  const found = new MarkBuffer()
  /** The colors depend on the text up to here. */
  let end = 0
  const read = () => {
    found.clear()
    end = readDirectives(view.model.text, found)
    if (found.length || colors.length) colors.replace(0, Infinity, found)
  }
  read()
  const hide = view.showColors(colors)
  const unsubscribe = view.model.subscribe(({ before, after, changes }) => {
    if (before !== after && (!changes.length || changes[0]!.from <= end)) read()
  })
  return () => {
    unsubscribe()
    hide()
  }
}

/** Finds the parts of the directives at the start of a text. Returns how much of it they need. */
export function readDirectives(text: Text, found: MarkBuffer): number {
  let source = text.slice(0, Math.min(text.length, 256))
  const start = source.search(/\S/)
  if (start < 0) return source.length
  if (!source.startsWith('/*', start)) return start + 1
  source = text.slice(0, Math.min(text.length, LONGEST))
  const close = source.indexOf('*/', start + 2)
  const end = close < 0 ? source.length : close
  let mode = Mode.Prose
  let at = start + 2
  const add = (to: number, role: number) => {
    found.push(at, to, role)
    at = to
  }
  while (at < end) {
    const char = source[at]!
    if (char === '@' && mode !== Mode.Value && mode !== Mode.Argument) {
      NAME.lastIndex = at + 1
      add(at + 1 + NAME.exec(source)![0].length, FUNCTION)
      mode = Mode.Name
      // Options may be on another line than the ones before, but not than the name.
      if (source[at] !== '<' && source[at] !== '(') {
        const next = /^[^\S\n]*[<(]/.exec(source.slice(at, at + 256))
        if (next) at += next[0].length - 1
        else mode = Mode.Prose
      }
    } else if (mode === Mode.Prose) {
      const next = source.indexOf('@', at)
      at = next < 0 ? end : next
    } else if (/\s/.test(char)) at++
    else if (mode === Mode.Name) {
      if (char === '<' || char === '(') {
        add(at + 1, OPERATOR)
        mode = char === '<' ? Mode.Option : Mode.Argument
      } else mode = Mode.Prose
    } else if (char === '"' || char === "'") {
      let to = at + 1
      while (to < end && source[to] !== char) to += source[to] === '\\' ? 2 : 1
      add(Math.min(end, to + 1), STRING)
    } else if (char === ',') {
      add(at + 1, OPERATOR)
      if (mode === Mode.Value) mode = Mode.Option
    } else if (char === '=' && mode === Mode.Option) {
      add(at + 1, OPERATOR)
      mode = Mode.Value
    } else if (char === '>' && mode !== Mode.Argument) {
      add(at + 1, OPERATOR)
      mode = Mode.Name
    } else if (char === ')' && mode === Mode.Argument) {
      add(at + 1, OPERATOR)
      mode = Mode.Prose
    } else {
      WORD.lastIndex = at
      const word = WORD.exec(source)?.[0]
      if (!word) add(at + 1, OPERATOR)
      else {
        const to = Math.min(end, at + word.length)
        if (mode === Mode.Option) add(to, PROPERTY)
        else if (word === 'true' || word === 'false' || word === 'null') add(to, KEYWORD)
        else add(to, NUMERIC.test(word) ? NUMBER : STRING)
      }
    }
  }
  return close < 0 ? Math.max(end, LONGEST) : close + 1
}
