import { ARRAY, LITERAL, OBJECT, STRING, type Tape } from '@salpland/json-source/tape'
import { humanizeKey } from './formValues'
import { titleOf } from './formSchema'
import type { Shape } from './shapes'

/** Nobody reads more of a value in one line, and only the start has to be taken from the text. */
const LONGEST_VALUE = 240
const LONGEST_PREVIEW = 96
const LONGEST_PART = 32

const cut = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1)}…` : text

/** A string on one line, without reading more of it than anybody sees. */
export function lineOf(tape: Tape, entry: number, longest = LONGEST_VALUE): string {
  const start = tape.start(entry)
  const end = tape.end(entry)
  if (tape.kind(entry) !== STRING) return tape.text.slice(start, Math.min(end, start + longest))
  const isLong = end - start > longest * 2
  const text = isLong
    ? tape.text.slice(start + 1, start + longest).replace(/\\.?$/, '')
    : tape.string(entry)!
  return cut(text.replace(/\\n|\s*\n\s*/g, ' ↵ '), longest)
}

/** A name that stands for an item: the first text in it, preferably what looks like its name. */
const NAMES = new Set(['name', 'identifier', 'id', 'event', 'test', 'condition', 'type'])

/** What is in a group or a list, in words. Reads only as much as fits. */
export function previewOf(tape: Tape, entry: number, shape: Shape | null): string {
  const end = tape.after(entry)
  if (end === entry + 1) return tape.kind(entry) === ARRAY ? 'Empty list' : 'Empty'
  if (tape.kind(entry) === ARRAY) {
    if (tape.kind(entry + 1) <= ARRAY) {
      const count = tape.childCount(entry)
      return count === 1 ? '1 item' : `${count} items`
    }
    let text = ''
    for (let at = entry + 1; at < end && text.length < LONGEST_PREVIEW; at = tape.after(at))
      text += (text ? ', ' : '') + (tape.kind(at) <= ARRAY ? '…' : lineOf(tape, at, LONGEST_PART))
    return cut(text, LONGEST_PREVIEW)
  }
  let text = ''
  for (let at = entry + 1; at < end && text.length < LONGEST_PREVIEW; at = tape.after(at)) {
    const key = tape.keyText(at)
    const property = shape?.members.property(tape.key(at))
    const name = (property && titleOf(property)) || humanizeKey(key)
    text += text ? ' · ' : ''
    if (tape.kind(at) === STRING && NAMES.has(key)) text += lineOf(tape, at, LONGEST_PART)
    else text += tape.kind(at) <= ARRAY ? name : `${name} ${wordOf(tape, at)}`
  }
  return cut(text, LONGEST_PREVIEW)
}

function wordOf(tape: Tape, entry: number): string {
  const text = lineOf(tape, entry, LONGEST_PART)
  if (tape.kind(entry) !== LITERAL) return text
  return text === 'true' ? 'on' : text === 'false' ? 'off' : text === 'null' ? 'nothing' : text
}

export type ValueType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'

export function typeOf(tape: Tape, entry: number): ValueType {
  const kind = tape.kind(entry)
  if (kind === OBJECT) return 'object'
  if (kind === ARRAY) return 'array'
  if (kind === STRING) return 'string'
  const start = tape.start(entry)
  const first = tape.text.slice(start, Math.min(start + 1, tape.end(entry)))
  return first === 't' || first === 'f' ? 'boolean' : first === 'n' ? 'null' : 'number'
}
