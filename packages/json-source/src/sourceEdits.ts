import { Strings } from '@salpland/columns'
import { Edits, keyLength, type Lines } from './edits'
import { write, type JsonEdit } from './jsonEdit'
import {
  childPointer,
  escapePointerSegment,
  lastPointerSegmentOf,
  parentPointerOf,
  uniqueKey
} from './jsonPointer'
import { ARRAY, NONE, OBJECT, STRING, Tape } from './tape'

/**
 * Edits of files that are not open in an editor, from one string to the next. They write the same
 * as {@link Edits} does for an editor. Null means that the text is broken or has no such place.
 */

/** A string with the lines of an editor's text. A line is told by where it starts. */
class Plain implements Lines {
  constructor(readonly source: string) {}

  get length(): number {
    return this.source.length
  }

  slice(from: number, to: number): string {
    return this.source.slice(from, to)
  }

  lineAt(position: number): number {
    return position ? this.source.lastIndexOf('\n', position - 1) + 1 : 0
  }

  lineStart(line: number): number {
    return line
  }

  lineEnd(line: number): number {
    const end = this.source.indexOf('\n', line)
    return end < 0 ? this.source.length : end
  }
}

interface Reading {
  readonly source: string
  readonly tape: Tape<Plain>
  /** The text after the last edit, which is read only if somebody goes on with it. */
  next?: { readonly source: string; readonly changes: ReturnType<Edits['sorted']> }
}

/**
 * The last text. Most edits and questions follow each other, each with the text of the one before,
 * so that only the first has to read all of it. Nothing stays once whoever asked is done.
 */
let last: Reading | undefined
let isLeaving = false

function open(source: string): Tape<Plain> | null {
  const next = last?.next
  if (last && next?.source === source) {
    last.tape.update(new Plain(source), next.changes)
    last = { source, tape: last.tape }
  } else if (last?.source !== source)
    last = { source, tape: new Tape(new Plain(source), new Strings()) }
  if (!isLeaving) {
    isLeaving = true
    queueMicrotask(() => {
      isLeaving = false
      last = undefined
    })
  }
  const { tape } = last!
  return tape.isBroken || !tape.count ? null : tape
}

/** The text with some changes. Null if there is nothing that could be changed. */
function change(
  source: string,
  collect: (tape: Tape<Plain>, edits: Edits<Plain>) => boolean
): string | null {
  const tape = open(source)
  if (!tape) return null
  const edits = new Edits(tape)
  if (!collect(tape, edits)) return null
  const changes = edits.sorted()
  const hasReturns = source.includes('\r\n')
  let result = ''
  let at = 0
  for (const edit of changes) {
    if (hasReturns) edit.insert = edit.insert.replace(/\r?\n/g, '\r\n')
    result += source.slice(at, edit.from) + edit.insert
    at = edit.to
  }
  result += source.slice(at)
  last!.next = { source: result, changes }
  return result
}

const apply = (source: string, edit: JsonEdit) =>
  change(source, (tape, edits) => write(tape, edits, edit))

function entryOf(source: string, pointer: string, kind?: number): number {
  const tape = open(source)
  const entry = tape ? tape.find(pointer) : NONE
  return entry !== NONE && kind !== undefined && tape!.kind(entry) !== kind ? NONE : entry
}

// Reading

export function hasJsoncValue(source: string, pointer: string): boolean {
  return entryOf(source, pointer) !== NONE
}

/** The value at a pointer, with everything in it. */
export function jsoncNodeValue(source: string, pointer: string): unknown {
  const entry = entryOf(source, pointer)
  return entry === NONE ? undefined : open(source)!.value(entry)
}

export function jsoncValueKind(
  source: string,
  pointer: string
): 'object' | 'array' | 'string' | 'atom' | null {
  const entry = entryOf(source, pointer)
  if (entry === NONE) return null
  const kind = open(source)!.kind(entry)
  return kind === OBJECT ? 'object' : kind === ARRAY ? 'array' : kind === STRING ? 'string' : 'atom'
}

/** The names in an object, each once. */
export function jsoncObjectKeys(source: string, pointer: string): string[] {
  const entry = entryOf(source, pointer, OBJECT)
  if (entry === NONE) return []
  const tape = open(source)!
  const keys = new Set<string>()
  for (let at = entry + 1; at < tape.after(entry); at = tape.after(at)) keys.add(tape.keyText(at))
  return [...keys]
}

export function jsoncArrayLength(source: string, pointer: string): number {
  const entry = entryOf(source, pointer, ARRAY)
  return entry === NONE ? 0 : open(source)!.childCount(entry)
}

/** Where a value is in the text. A member starts with its name, an item with its value. */
export interface JsoncNodeLocation {
  readonly start: number
  readonly end: number
  readonly valueStart: number
  readonly keyEnd?: number
}

function locationOf(tape: Tape<Plain>, entry: number): JsoncNodeLocation {
  const start = tape.memberStart(entry)
  const location = { start, end: tape.end(entry), valueStart: tape.start(entry) }
  return tape.key(entry) < 0 ? location : { ...location, keyEnd: start + keyLength(tape, entry) }
}

export function jsoncNodeLocation(source: string, pointer: string): JsoncNodeLocation | undefined {
  const entry = entryOf(source, pointer)
  return entry === NONE ? undefined : locationOf(open(source)!, entry)
}

/** Every value of a file by its pointer. Empty if the text is broken. */
export function jsoncNodeLocations(source: string): Map<string, JsoncNodeLocation> {
  const locations = new Map<string, JsoncNodeLocation>()
  const tape = open(source)
  if (!tape) return locations
  const visit = (entry: number, pointer: string) => {
    locations.set(pointer, locationOf(tape, entry))
    const isList = tape.kind(entry) === ARRAY
    let index = 0
    for (let at = entry + 1; at < tape.after(entry); at = tape.after(at))
      visit(at, childPointer(pointer, isList ? index++ : tape.keyText(at)))
  }
  visit(0, '')
  return locations
}

// Writing

/** Another value for one that is there. */
export function replaceJsoncValue(source: string, pointer: string, value: unknown): string | null {
  return hasJsoncValue(source, pointer) ? apply(source, { kind: 'set', pointer, value }) : null
}

/** Adds a member at the end of an object. */
export function appendJsoncObjectProperty(
  source: string,
  pointer: string,
  key: string,
  value: unknown
): string | null {
  return change(source, (tape, edits) => {
    const entry = tape.find(pointer)
    if (entry === NONE || tape.kind(entry) !== OBJECT) return false
    edits.append(entry, key, value)
    return true
  })
}

export function appendJsoncArrayItem(
  source: string,
  pointer: string,
  value: unknown
): string | null {
  return entryOf(source, pointer, ARRAY) === NONE
    ? null
    : apply(source, { kind: 'append', pointer, value })
}

export function removeJsoncNode(source: string, pointer: string): string | null {
  return apply(source, { kind: 'remove', pointer })
}

export function renameJsoncProperty(source: string, pointer: string, key: string): string | null {
  // Its own name is not one that is taken.
  if (key.trim() === lastPointerSegmentOf(pointer))
    return hasJsoncValue(source, pointer) ? source : null
  return apply(source, { kind: 'rename', pointer, key })
}

/** Adds a copy of a member or an item, with its comments, behind all others. */
export function duplicateJsoncNode(source: string, pointer: string): string | null {
  return change(source, (tape, edits) => {
    const entry = tape.find(pointer)
    if (entry <= 0) return false
    const parent = tape.parent(entry)
    const isTaken = (key: string) => tape.named(parent, key) !== NONE
    const suffix = (attempt: number) => (attempt === 1 ? '_copy' : `_copy${attempt}`)
    const key = tape.key(entry) < 0 ? null : uniqueKey(tape.keyText(entry), isTaken, suffix)
    edits.append(parent, key, edits.copy(entry))
    return true
  })
}

/** Moves an item to the place of another one, and those between them by one. */
export function moveJsoncItem(
  source: string,
  pointer: string,
  from: number,
  to: number
): string | null {
  if (from === to) return jsoncArrayLength(source, pointer) > from ? source : null
  return change(source, (tape, edits) => {
    const list = tape.find(pointer)
    if (list === NONE || tape.kind(list) !== ARRAY) return false
    if (edits.move(list, from, to)) return true
    // A comment would swallow what follows it, so all comments stay where they are.
    const items: number[] = []
    for (let at = list + 1; at < tape.after(list); at = tape.after(at)) items.push(at)
    if (items[from] === undefined || items[to] === undefined) return false
    const order = [...items]
    order.splice(to, 0, ...order.splice(from, 1))
    order.forEach((item, index) => {
      if (item !== items[index]) edits.replace(items[index]!, edits.copy(item))
    })
    return true
  })
}

/** The JSON pointer of a path. */
export function pathPointer(path: readonly (string | number)[]): string {
  return path.map(name => `/${escapePointerSegment(String(name))}`).join('')
}

/**
 * Sets the value at a path, or removes it with `undefined`. Whatever is missing on the way there
 * is added: a list for a number, and an object for a name.
 */
export function setJsoncPath(
  source: string,
  path: readonly (string | number)[],
  value: unknown
): string {
  const target = pathPointer(path)
  if (value === undefined) return removeJsoncNode(source, target) ?? source
  let next: string | null = null
  if (hasJsoncValue(source, target)) next = replaceJsoncValue(source, target, value)
  else {
    let depth = path.length - 1
    while (depth > 0 && !hasJsoncValue(source, pathPointer(path.slice(0, depth)))) {
      const name = path[depth--]!
      value = typeof name === 'number' ? [value] : { [name]: value }
    }
    const parent = parentPointerOf(pathPointer(path.slice(0, depth + 1)))
    const name = path[depth]!
    next =
      jsoncValueKind(source, parent) === 'array'
        ? typeof name === 'number'
          ? appendJsoncArrayItem(source, parent, value)
          : null
        : appendJsoncObjectProperty(source, parent, String(name), value)
  }
  if (next === null) throw new Error(`Could not write ${target}.`)
  return next
}
