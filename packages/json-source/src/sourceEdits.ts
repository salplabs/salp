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

/** The structure that a file and what became of it share, and the one it fits right now. */
interface Reading {
  readonly tape: Tape<Plain>
  /** Whether its lines end with `\r\n`, which no edit changes. */
  readonly hasReturns: boolean
  file: Jsonc
}

/**
 * A file that is not open in an editor. Every edit gives another one and leaves this one as it was,
 * and they write the same as {@link Edits} does for an editor. Null means that the text is broken
 * or has no such place. The structure goes along from one to the next, so only the first has to
 * read the whole text.
 */
export class Jsonc {
  private reading: Reading | undefined
  private before: Jsonc | undefined
  private changes: ReturnType<Edits['sorted']> | undefined

  constructor(readonly source: string) {}

  /** The structure of the text, or null if that is broken. */
  open(): Tape<Plain> | null {
    let { reading } = this
    if (reading?.file !== this) {
      const text = new Plain(this.source)
      const { before } = this
      reading = before?.reading
      if (reading && reading.file === before) reading.tape.update(text, this.changes!)
      else
        reading = {
          tape: new Tape(text, new Strings()),
          hasReturns: this.source.includes('\r\n'),
          file: this
        }
      reading.file = this
      this.reading = reading
      this.before = this.changes = undefined
    }
    const { tape } = reading
    return tape.isBroken || !tape.count ? null : tape
  }

  /** The text with some changes. Null if there is nothing that could be changed. */
  change(collect: (tape: Tape<Plain>, edits: Edits<Plain>) => boolean): Jsonc | null {
    const tape = this.open()
    if (!tape) return null
    const edits = new Edits(tape)
    if (!collect(tape, edits)) return null
    const changes = edits.sorted()
    if (!changes.length) return this
    const { source } = this
    const { hasReturns } = this.reading!
    let result = ''
    let at = 0
    for (const edit of changes) {
      if (hasReturns) edit.insert = edit.insert.replace(/\r?\n/g, '\r\n')
      result += source.slice(at, edit.from) + edit.insert
      at = edit.to
    }
    const next = new Jsonc(result + source.slice(at))
    next.before = this
    next.changes = changes
    return next
  }
}

/** Edits a file for somebody who has it as text and wants it back like that. */
export function editJsonc(source: string, edit: (file: Jsonc) => Jsonc | null): string | null {
  return edit(new Jsonc(source))?.source ?? null
}

const apply = (file: Jsonc, edit: JsonEdit) =>
  file.change((tape, edits) => write(tape, edits, edit))

function entryOf(file: Jsonc, pointer: string, kind?: number): number {
  const tape = file.open()
  const entry = tape ? tape.find(pointer) : NONE
  return entry !== NONE && kind !== undefined && tape!.kind(entry) !== kind ? NONE : entry
}

// Reading

export function hasJsoncValue(file: Jsonc, pointer: string): boolean {
  return entryOf(file, pointer) !== NONE
}

/** The value at a pointer, with everything in it. */
export function jsoncNodeValue(file: Jsonc, pointer: string): unknown {
  const entry = entryOf(file, pointer)
  return entry === NONE ? undefined : file.open()!.value(entry)
}

export function jsoncValueKind(
  file: Jsonc,
  pointer: string
): 'object' | 'array' | 'string' | 'atom' | null {
  const entry = entryOf(file, pointer)
  if (entry === NONE) return null
  const kind = file.open()!.kind(entry)
  return kind === OBJECT ? 'object' : kind === ARRAY ? 'array' : kind === STRING ? 'string' : 'atom'
}

/** The names in an object, each once. */
export function jsoncObjectKeys(file: Jsonc, pointer: string): string[] {
  const entry = entryOf(file, pointer, OBJECT)
  if (entry === NONE) return []
  const tape = file.open()!
  const keys = new Set<string>()
  for (let at = entry + 1; at < tape.after(entry); at = tape.after(at)) keys.add(tape.keyText(at))
  return [...keys]
}

export function jsoncArrayLength(file: Jsonc, pointer: string): number {
  const entry = entryOf(file, pointer, ARRAY)
  return entry === NONE ? 0 : file.open()!.childCount(entry)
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

export function jsoncNodeLocation(file: Jsonc, pointer: string): JsoncNodeLocation | undefined {
  const entry = entryOf(file, pointer)
  return entry === NONE ? undefined : locationOf(file.open()!, entry)
}

/** Every value of a file by its pointer. Empty if the text is broken. */
export function jsoncNodeLocations(file: Jsonc): Map<string, JsoncNodeLocation> {
  const locations = new Map<string, JsoncNodeLocation>()
  const tape = file.open()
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
export function replaceJsoncValue(file: Jsonc, pointer: string, value: unknown): Jsonc | null {
  return hasJsoncValue(file, pointer) ? apply(file, { kind: 'set', pointer, value }) : null
}

/** Adds a member at the end of an object. */
export function appendJsoncObjectProperty(
  file: Jsonc,
  pointer: string,
  key: string,
  value: unknown
): Jsonc | null {
  return file.change((tape, edits) => {
    const entry = tape.find(pointer)
    if (entry === NONE || tape.kind(entry) !== OBJECT) return false
    edits.append(entry, key, value)
    return true
  })
}

export function appendJsoncArrayItem(file: Jsonc, pointer: string, value: unknown): Jsonc | null {
  return entryOf(file, pointer, ARRAY) === NONE
    ? null
    : apply(file, { kind: 'append', pointer, value })
}

export function removeJsoncNode(file: Jsonc, pointer: string): Jsonc | null {
  return apply(file, { kind: 'remove', pointer })
}

export function renameJsoncProperty(file: Jsonc, pointer: string, key: string): Jsonc | null {
  // Its own name is not one that is taken.
  if (key.trim() === lastPointerSegmentOf(pointer))
    return hasJsoncValue(file, pointer) ? file : null
  return apply(file, { kind: 'rename', pointer, key })
}

/** Adds a copy of a member or an item, with its comments, behind all others. */
export function duplicateJsoncNode(file: Jsonc, pointer: string): Jsonc | null {
  return file.change((tape, edits) => {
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
  file: Jsonc,
  pointer: string,
  from: number,
  to: number
): Jsonc | null {
  if (from === to) return jsoncArrayLength(file, pointer) > from ? file : null
  return file.change((tape, edits) => {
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
  file: Jsonc,
  path: readonly (string | number)[],
  value: unknown
): Jsonc {
  const target = pathPointer(path)
  if (value === undefined) return removeJsoncNode(file, target) ?? file
  let next: Jsonc | null = null
  if (hasJsoncValue(file, target)) next = replaceJsoncValue(file, target, value)
  else {
    let depth = path.length - 1
    while (depth > 0 && !hasJsoncValue(file, pathPointer(path.slice(0, depth)))) {
      const name = path[depth--]!
      value = typeof name === 'number' ? [value] : { [name]: value }
    }
    const parent = parentPointerOf(pathPointer(path.slice(0, depth + 1)))
    const name = path[depth]!
    next =
      jsoncValueKind(file, parent) === 'array'
        ? typeof name === 'number'
          ? appendJsoncArrayItem(file, parent, value)
          : null
        : appendJsoncObjectProperty(file, parent, String(name), value)
  }
  if (next === null) throw new Error(`Could not write ${target}.`)
  return next
}
