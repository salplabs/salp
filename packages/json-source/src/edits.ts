import type { Changes, Text } from '@salplabs/pegea/document'
import { jsonEquals } from './jsonEquals'
import { isJsonObject } from './jsonPointer'
import { ARRAY, NONE, OBJECT, type Source, type Tape } from './tape'

/** A text whose lines are known: the one of an editor, or a {@link Source} that finds them itself. */
export type Lines = Source & Pick<Text, 'lineAt' | 'lineStart' | 'lineEnd'>

/**
 * Collects changes to a file that belong together. Every value has a known place in the text, so
 * nothing else is read or written, and comments and formatting stay as they are.
 */
export class Edits<T extends Lines = Text> {
  private readonly changes: { from: number; to: number; insert: string }[] = []
  /** What comes behind all members of a container. Written at the end, because it can become more. */
  private readonly added = new Map<number, (readonly [string | null, unknown])[]>()
  private readonly unit: string

  constructor(readonly tape: Tape<T>) {
    this.unit = indentationOf(tape)
  }

  get isEmpty(): boolean {
    return !this.changes.length && !this.added.size
  }

  /** All changes in the order of the file. */
  sorted(): { from: number; to: number; insert: string }[] {
    for (const [container, members] of this.added) this.writeAll(container, members)
    this.added.clear()
    return this.changes.toSorted((a, b) => a.from - b.from || a.to - b.to)
  }

  /** What an {@link EditorDocument} takes. */
  finish(this: Edits<Text>): Changes {
    let text = this.tape.text.create('')
    let last = ''
    // The same value often goes to many places, and these can share it.
    return this.sorted().map(({ from, to, insert }) => {
      if (insert !== last) text = text.create((last = insert))
      return { from, to, insert: text }
    })
  }

  private write(from: number, to: number, insert: string): void {
    this.changes.push({ from, to, insert })
  }

  replace(entry: number, value: unknown): void {
    const { tape } = this
    // Items stay where they are, with the comments between them.
    if (Array.isArray(value) && value.length && tape.kind(entry) === ARRAY) {
      if (value.length === tape.childCount(entry)) {
        let at = entry + 1
        for (const item of value) {
          this.replace(at, item)
          at = tape.after(at)
        }
        return
      }
    }
    const indent = isSimple(value) ? '' : this.indentAt(tape.memberStart(entry))
    const source = this.print(value, indent)
    if (source !== tape.source(entry)) this.write(tape.start(entry), tape.end(entry), source)
  }

  rename(entry: number, key: string): void {
    const { tape } = this
    const start = tape.memberStart(entry)
    this.write(start, start + keyLength(tape, entry), JSON.stringify(key))
  }

  /** A value of the file, to be written somewhere else with its comments. */
  copy(entry: number): Copy {
    const { tape } = this
    return new Copy(tape.source(entry), this.indentAt(tape.memberStart(entry)))
  }

  /** Adds a member to an object, or an item to a list when `key` is null. */
  append(container: number, key: string | null, value: unknown): void {
    this.appendAll(container, [[key, value]])
  }

  appendAll(container: number, members: readonly (readonly [string | null, unknown])[]): void {
    this.added.set(container, [...(this.added.get(container) ?? []), ...members])
  }

  private writeAll(
    container: number,
    members: readonly (readonly [string | null, unknown])[]
  ): void {
    const { tape } = this
    const { text } = tape
    const open = tape.start(container)
    const close = tape.end(container) - 1
    const print = (indent: string, separator: string) =>
      members
        .map(
          ([key, value]) =>
            `${key === null ? '' : `${JSON.stringify(key)}: `}${this.print(value, indent)}`
        )
        .join(separator)
    if (tape.after(container) === container + 1) {
      const inner = text.slice(open + 1, close)
      const indent = this.indentAt(open)
      const lines = `\n${indent}${this.unit}`
      const block = `${lines}${print(indent + this.unit, `,${lines}`)}\n${indent}`
      // Behind comments, if there are any.
      if (inner.trim()) this.write(open + 1 + inner.trimEnd().length, close, block)
      else if (tape.kind(container) === ARRAY && members.every(([, value]) => isSimple(value)))
        this.write(open + 1, close, print(indent, ', '))
      else this.write(open + 1, close, block)
      return
    }
    const last = tape.lastOf(container)
    const comma = commaAfter(tape, container, last)
    const end = this.valueEnd(last, comma)
    const line = text.lineAt(open)
    const outer = this.indentAt(open)
    const isBeside = text.lineAt(tape.memberStart(last)) === line
    const indent = isBeside ? outer + this.unit : this.indentAt(tape.memberStart(last))
    let separator = `\n${indent}`
    let block = print(indent, `,${separator}`)
    // What is on one line stays there, unless the new value needs lines of its own.
    const isOnOneLine = text.lineAt(close) === line
    const isShort = isOnOneLine && !print(outer, ', ').includes('\n')
    if (isShort) {
      separator = ' '
      block = print(outer, ', ')
    }
    const at = comma < 0 ? end : comma + 1
    // A comment behind the last member on its line stays with it.
    const tail = isShort ? at : this.tailEnd(at)
    if (comma >= 0) block += ','
    else if (tail === at) separator = `,${separator}`
    else this.write(at, at, ',')
    if (isShort || !isOnOneLine) return this.write(tail, tail, separator + block)
    // Nothing else is worth many changes to a file without any lines.
    if (close - open < MOST_INDENT)
      for (let member = container + 1; member <= last; member = tape.after(member)) {
        const start = tape.memberStart(member)
        const from = text.slice(open, start).trimEnd().length + open
        this.write(from, start, `\n${indent}`)
      }
    const rest = text.slice(tail, close).trimEnd().length + tail
    this.write(rest, close, `${separator}${block}\n${outer}`)
  }

  /** Inserts list items without rewriting their neighbours or the separator before them. */
  insertBefore(entry: number, values: readonly unknown[]): void {
    const { tape } = this
    const start = tape.memberStart(entry)
    const indent = this.indentAt(start)
    const line = tape.text.lineStart(tape.text.lineAt(start))
    const gap =
      line > tape.start(tape.parent(entry)) && !tape.text.slice(line, start).trim()
        ? ',\n' + indent
        : ', '
    this.write(start, start, values.map(value => this.print(value, indent) + gap).join(''))
  }

  /** Writes a value right behind another one, before whatever follows it. */
  insertAfter(entry: number, key: string | null, value: unknown): void {
    const { tape } = this
    const { text } = tape
    const start = tape.memberStart(entry)
    const from = text.lineStart(text.lineAt(start))
    const isOnOwnLine = from <= tape.start(tape.parent(entry)) || !text.slice(from, start).trim()
    const indent = this.indentAt(start)
    const separator = isOnOwnLine && from > tape.start(tape.parent(entry)) ? `\n${indent}` : ' '
    const name = key === null ? '' : `${JSON.stringify(key)}: `
    const parent = tape.parent(entry)
    const comma = key === null ? commaAfter(tape, parent, entry) : NONE
    if (comma !== NONE) {
      // A same-line comment following the separator stays with the original.
      const tail = this.tailEnd(comma + 1)
      if (tail !== comma + 1) {
        const gap = text
          .slice(comma + 1, tail)
          .trimStart()
          .startsWith('//')
          ? '\n' + indent
          : separator
        this.write(tail, tail, gap + this.print(value, indent) + ',')
        return
      }
    }
    const end = comma === NONE ? this.valueEnd(entry, comma) : comma
    this.write(end, end, `,${separator}${name}${this.print(value, indent)}`)
  }

  /**
   * Moves a member to the place of another one, and those between them by one. Comments above a
   * member, and behind it on the same line, stay with it. Returns false if they are in the way.
   */
  move(
    container: number,
    from: number,
    to: number,
    options?: { replacements?: ReadonlyMap<number, string>; separateLines?: boolean }
  ): false | { first: number; split: number; end: number } {
    const { tape } = this
    const { text } = tape
    const members: Member[] = []
    let gap = tape.start(container) + 1
    let entry = container + 1
    const first = Math.min(from, to)
    const last = Math.max(from, to)
    if (first < 0 || first === last) return false
    for (let index = 0; index <= last && entry < tape.after(container); index++) {
      if (index < first - 1) {
        entry = tape.after(entry)
        continue
      }
      const comma = commaAfter(tape, container, entry)
      if (index < first) {
        gap = this.tailEnd(comma + 1)
        entry = tape.after(entry)
        continue
      }
      const start = tape.memberStart(entry)
      const comment = text.slice(gap, start).search(/\/[/*]/)
      const hasComment = comma >= 0 && !!text.slice(tape.end(entry), comma).trim()
      const end = hasComment ? comma : this.valueEnd(entry, comma)
      const tail = comma >= 0 ? comma + 1 : end
      const tailEnd = this.tailEnd(tail)
      members.push({
        entry,
        valueStart: tape.start(entry),
        valueEnd: tape.end(entry),
        start: comment < 0 ? start : gap + comment,
        end,
        tail,
        tailEnd
      })
      gap = tailEnd
      entry = tape.after(entry)
    }
    from -= first
    to -= first
    if (!members[from] || !members[to]) return false
    const order = members.map((_, index) => index)
    order.splice(to, 0, ...order.splice(from, 1))
    // What follows would become a part of a comment that goes to the end of its line.
    const blocked = (source: number, index: number) => {
      const { tail, tailEnd } = members[source]!
      const rest = members[index]!.tailEnd
      return (
        source !== index &&
        text.slice(tail, tailEnd).includes('//') &&
        !/[\r\n]/.test(text.slice(rest, rest + 1))
      )
    }
    if (!options?.separateLines && order.some(blocked)) return false
    order.forEach((source, index) => {
      if (source === index) return
      const old = members[index]!
      const next = members[source]!
      const value = options?.replacements?.get(source + first)
      this.write(
        old.start,
        old.end,
        value === undefined
          ? text.slice(next.start, next.end)
          : text.slice(next.start, next.valueStart) +
              JSON.stringify(value) +
              text.slice(next.valueEnd, next.end)
      )
      if (old.tail !== old.tailEnd || next.tail !== next.tailEnd)
        this.write(
          old.tail,
          old.tailEnd,
          text.slice(next.tail, next.tailEnd) +
            (blocked(source, index) ? '\n' + this.indentAt(old.start) : '')
        )
    })
    // A move swaps two consecutive runs of entries, including their descendants.
    return { first: members[0]!.entry, split: members[order[0]!]!.entry, end: entry }
  }

  /** A final block comment before ] belongs to the item, like one before a comma. */
  private valueEnd(entry: number, comma: number): number {
    const end = this.tape.end(entry)
    if (comma >= 0 || this.tape.kind(this.tape.parent(entry)) !== ARRAY) return end
    const tail = this.tailEnd(end)
    return this.tape.text.slice(end, tail).trimStart().startsWith('/*') ? tail : end
  }

  /**
   * Changes a value of the file from `a` to `b`, and writes only where they differ. What both have
   * stays as the file has it, with its comments. `a` can leave out what the file says and nobody
   * wants to change, or say what it leaves out.
   */
  writeDifference(entry: number, a: unknown, b: unknown): void {
    const { tape } = this
    if (isJsonObject(a) && isJsonObject(b) && tape.kind(entry) === OBJECT) {
      const removed: number[] = []
      const added: [string, unknown][] = []
      const visit = (key: string, before: unknown, after: unknown) => {
        if (before === after) return
        const child = tape.named(entry, key)
        if (child !== NONE && after !== undefined) this.writeDifference(child, before, after)
        else if (child !== NONE) removed.push(child)
        else if (!jsonEquals(before, after)) added.push([key, after])
      }
      for (const key in a)
        if (Object.hasOwn(a, key)) visit(key, a[key], Object.hasOwn(b, key) ? b[key] : undefined)
      for (const key in b)
        if (Object.hasOwn(b, key) && !Object.hasOwn(a, key)) visit(key, undefined, b[key])
      // Reuse a vacated slot when a key is renamed or moved. Appending
      // after a removed last child could otherwise strand a comma.
      while (removed.length && added.length) {
        const old = removed.pop()!
        const [key, value] = added.pop()!
        this.rename(old, key)
        this.writeDifference(old, tape.value(old), value)
      }
      if (added.length) this.appendAll(entry, added)
      if (removed.length)
        this.removeAll(
          entry,
          removed.sort((x, y) => x - y)
        )
    } else if (Array.isArray(a) && Array.isArray(b) && tape.kind(entry) === ARRAY) {
      let from = 0,
        end = a.length,
        to = b.length
      while (from < end && from < to && jsonEquals(a[from], b[from])) from++
      while (from < end && from < to && jsonEquals(a[end - 1], b[to - 1])) {
        end--
        to--
      }
      if (from === end && from === to) return
      const items: number[] = []
      for (let at = entry + 1; at < tape.after(entry); at = tape.after(at)) items.push(at)
      if (items.length !== a.length) return this.replace(entry, b)
      const last = end - 1
      // One item went to the other end of what changed, the rest moved up.
      const isMove = (x: unknown[], y: unknown[]) =>
        end === to &&
        from < last &&
        jsonEquals(x[from], y[last]) &&
        jsonEquals(x.slice(from + 1, end), y.slice(from, last))
      if (isMove(a, b) && this.move(entry, from, last)) return
      if (isMove(b, a) && this.move(entry, last, from)) return
      for (; from < end && from < to; from++) this.writeDifference(items[from]!, a[from], b[from])
      if (from < end) return this.removeAll(entry, items.slice(from, end))
      const added = b.slice(from, to)
      if (!added.length) return
      if (end < a.length) this.insertBefore(items[end]!, added)
      else
        this.appendAll(
          entry,
          added.map(value => [null, value])
        )
    } else if (!jsonEquals(a, b)) this.replace(entry, b)
  }

  remove(entry: number): void {
    this.removeAll(this.tape.parent(entry), [entry])
  }

  /** Remove each subtree once in document order, grouping siblings so they share the correct commas. */
  removeEntries(entries: readonly number[]): void {
    const groups = new Map<number, number[]>()
    let end = 0
    for (const entry of entries.toSorted((a, b) => a - b)) {
      if (entry < end) continue
      end = this.tape.after(entry)
      const parent = this.tape.parent(entry)
      const siblings = groups.get(parent)
      if (siblings) siblings.push(entry)
      else groups.set(parent, [entry])
    }
    for (const [parent, siblings] of groups) this.removeAll(parent, siblings)
  }

  /** Removes some of the members of a container, in the order of the file, with their commas and lines. */
  removeAll(container: number, entries: readonly number[]): void {
    const { tape } = this
    const { text } = tape
    const open = tape.start(container) + 1
    const close = tape.end(container) - 1
    // The last ones have to take the comma before them along.
    let tail = entries.length
    if (
      tape.after(entries[tail - 1]!) === tape.after(container) &&
      commaAfter(tape, container, entries[tail - 1]!) < 0
    ) {
      tail--
      while (tail && tape.after(entries[tail - 1]!) === entries[tail]) tail--
    }
    for (let index = 0; index < tail; index++) {
      let from = tape.memberStart(entries[index]!)
      let to = commaAfter(tape, container, entries[index]!) + 1
      const start = text.lineStart(text.lineAt(from))
      const after = text.slice(to, text.lineEnd(text.lineAt(to)))
      if (start > open && !text.slice(start, from).trim() && !after.trim()) {
        from = start
        to = Math.min(close, to + after.length + 1)
      } else to += /^[ \t]*/.exec(after)![0].length
      this.write(from, to, '')
    }
    if (tail === entries.length) return
    const first = entries[tail]!
    const from = tape.memberStart(first)
    const to = this.valueEnd(entries[entries.length - 1]!, NONE)
    const previous = tape.lastOf(container, first)
    if (previous === NONE) {
      const isEmpty = !text.slice(open, from).trim() && !text.slice(to, close).trim()
      this.write(isEmpty ? open : from, isEmpty ? close : to, '')
      return
    }
    const comma = commaAfter(tape, container, previous)
    if (!text.slice(comma + 1, from).trim()) this.write(comma, to, '')
    else {
      this.write(comma, comma + 1, '')
      this.write(from, to, '')
    }
  }

  /** A value as it would be written on a line with this indentation. */
  print(value: unknown, indent: string): string {
    if (value instanceof Copy) return value.source.replaceAll(`\n${value.indent}`, `\n${indent}`)
    // Short lists of names stay on one line.
    if (Array.isArray(value) && value.every(isSimple))
      return `[${value.map(item => JSON.stringify(item)).join(', ')}]`
    if (Array.isArray(value)) {
      const inner = indent + this.unit
      return `[\n${value.map(item => inner + this.print(item, inner)).join(',\n')}\n${indent}]`
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value).filter(([, item]) => item !== undefined)
      if (!entries.length) return '{}'
      const inner = indent + this.unit
      return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${this.print(item, inner)}`).join(',\n')}\n${indent}}`
    }
    return JSON.stringify(value) ?? 'null'
  }

  /** The white space that the line of a position starts with. */
  private indentAt(position: number): string {
    const { text } = this.tape
    const from = text.lineStart(text.lineAt(position))
    // A whole file can be one line.
    return /^[ \t]*/.exec(text.slice(from, Math.min(from + MOST_INDENT, position)))![0]
  }

  /** Where the comments end that follow a position on the same line. */
  private tailEnd(position: number): number {
    const { text } = this.tape
    const end = text.lineEnd(text.lineAt(position))
    // A compact array can occupy one very long line. In the common case the
    // next token rules a comment out without copying the rest of the line.
    if (end - position > 32 && /^[ \t]*[^ \t/]/.test(text.slice(position, position + 32)))
      return position
    const line = text.slice(position, end)
    return position + (TAIL.exec(line)?.[0].length ?? 0)
  }
}

/** Where a member is with the comments that belong to it. */
interface Member {
  readonly entry: number
  readonly valueStart: number
  readonly valueEnd: number
  readonly start: number
  readonly end: number
  /** What is behind it on the same line. */
  readonly tail: number
  readonly tailEnd: number
}

const MOST_INDENT = 1000
const TAIL = /^[ \t]*(?:\/\/.*|\/\*[^\n]*?\*\/)/

export class Copy {
  constructor(
    readonly source: string,
    readonly indent: string
  ) {}
}

const isSimple = (value: unknown) => value === null || typeof value !== 'object'

export function keyLength(tape: Tape<Source>, entry: number): number {
  const start = tape.memberStart(entry)
  // Without a backslash, it is as long as the name.
  const { length } = tape.keyText(entry)
  if (!tape.text.slice(start, start + length + 2).includes('\\')) return length + 2
  return /^"(?:[^"\\]|\\.)*"/.exec(tape.text.slice(start, tape.start(entry)))![0].length
}

/** Where the comma behind an entry of a container is, or -1. Those in comments do not count. */
export function commaAfter(tape: Tape<Source>, container: number, entry: number): number {
  const next = tape.after(entry)
  const end = next < tape.after(container) ? tape.memberStart(next) : tape.end(container) - 1
  const { text, comments } = tape
  let at = tape.end(entry)
  // Only the gaps between comments can have one.
  for (let i = comments.lowerBound(at); ; i++) {
    const stop = i < comments.count ? Math.min(end, comments.start(i)) : end
    const comma = text.slice(at, stop).indexOf(',')
    if (comma >= 0) return at + comma
    if (stop === end) return NONE
    at = comments.end(i)
  }
}

/** How the file indents: as its first member that is on a line of its own. */
function indentationOf(tape: Tape<Lines>): string {
  const { text } = tape
  if (!tape.isBroken && tape.count > 1 && tape.kind(0) <= OBJECT) {
    const start = tape.memberStart(1)
    const from = text.lineStart(text.lineAt(start))
    const before = text.slice(from, start)
    if (from > tape.start(0) && before && !before.trim()) return before
  }
  // There can be a comment, at least.
  return /\n([ \t]+)\S/.exec(text.slice(0, Math.min(text.length, MOST_INDENT)))?.[1] ?? '  '
}
