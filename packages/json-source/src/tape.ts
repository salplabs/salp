import { CommentRanges, MULTILINE, TRAILING } from './commentRanges'
import { grown, type Strings } from '@salpland/columns'
import type { Text } from '@salpland/pegea/document'

/**
 * The structure of a JSONC file as flat arrays: one entry per value, in the order of the file. What
 * is inside an entry comes right after it, so `size` leads to its next sibling, and `parent` to what
 * is around it.
 *
 * An edit reads only the members it touched. It starts after the last one that is intact, and stops
 * as soon as it arrives at the start of an old one, since the file is the same from there. Edits
 * that only change texts and numbers, wherever they are, read nothing but these.
 */

/** A text that is read in pieces: a string, or the one of an editor. */
export type Source = Pick<Text, 'length' | 'slice'>

/** Where a text changed. Of what is new there, only the length matters. */
export interface Span {
  readonly from: number
  readonly to: number
  readonly insert: { readonly length: number }
}

export const OBJECT = 1
export const ARRAY = 2
export const STRING = 3
/** Numbers, true, false and null. */
export const LITERAL = 4

export const NONE = -1
/** Deeper files are as broken as those with a missing bracket. */
const MOST_LEVELS = 500
/** Instead of the name of an old member that has a new one. */
const ADOPTED = -2
/** After so many members out of order, it is faster to know where all of them are. */
const MOST_SEARCHES = 8

const escaped = (name: string) =>
  /[~/]/.test(name) ? name.replaceAll('~', '~0').replaceAll('/', '~1') : name

const COLUMNS = ['kind', 'start', 'length', 'size', 'parent', 'keyBack', 'key'] as const

class Columns {
  kind: Uint8Array<ArrayBuffer>
  start: Int32Array<ArrayBuffer>
  length: Int32Array<ArrayBuffer>
  /** Entries up to the next sibling, itself included. */
  size: Int32Array<ArrayBuffer>
  /** The container around it, or {@link NONE}. */
  parent: Int32Array<ArrayBuffer>
  /** From the start of the key to the start of the value, or 0 without a key. */
  keyBack: Int32Array<ArrayBuffer>
  key: Int32Array<ArrayBuffer>
  count = 0

  constructor(room: number) {
    this.kind = new Uint8Array(room)
    this.start = new Int32Array(room)
    this.length = new Int32Array(room)
    this.size = new Int32Array(room)
    this.parent = new Int32Array(room)
    this.keyBack = new Int32Array(room)
    this.key = new Int32Array(room)
  }

  reserve(count: number): void {
    if (count <= this.kind.length) return
    // Half as much again, because what is not used is the largest part of a file in memory.
    this.resize(Math.max(count, this.kind.length + (this.kind.length >> 1)))
  }

  /** Lets go of most of the room that a guess was wrong about. */
  trim(): void {
    const { count } = this
    if (this.kind.length > count + (count >> 3) + 64) this.resize(count + (count >> 4))
  }

  private resize(length: number): void {
    for (const name of COLUMNS) {
      const column = new (this[name].constructor as typeof Int32Array)(length)
      column.set(this[name].subarray(0, length))
      this[name] = column as Int32Array<ArrayBuffer> & Uint8Array<ArrayBuffer>
    }
  }

  push(kind: number, start: number, keyBack: number, key: number, parent: number): number {
    const at = this.count++
    if (at === this.kind.length) this.reserve(this.count)
    this.kind[at] = kind
    this.start[at] = start
    this.parent[at] = parent
    this.keyBack[at] = keyBack
    this.key[at] = key
    return at
  }

  /** Puts all entries of `from` in the place of those from `first` to `end`. */
  splice(first: number, end: number, from: Columns): void {
    const { count } = this
    const next = first + from.count
    this.reserve(count + next - end)
    for (const name of COLUMNS) {
      const column = this[name]
      if (next !== end) column.copyWithin(next, end, count)
      const source = from[name]
      // Faster than a view of the source for the few entries of a typical edit.
      if (from.count < 256) for (let at = 0; at < from.count; at++) column[first + at] = source[at]!
      else column.set(source.subarray(0, from.count), first)
    }
    this.count = count + next - end
  }
}

const isSpace = (code: number) =>
  code <= 32 ? code === 32 || code === 10 || code === 13 || code === 9 : code === 0xfeff

/** Reads a text in pieces, because an edit rarely needs more than the first one. */
class Reader {
  private piece = ''
  private base = 0
  private end = 0
  private text: Source | undefined

  /** From a position on, with everything up to another one at once. */
  open(text: Source, from: number, to = from): void {
    this.text = text
    this.base = from
    this.end = to
    this.piece = text.slice(from, to)
  }

  /** The character that {@link pastSpace} has stopped at, or -1 behind the end. */
  code = 0

  /** The first position from here on without white space. */
  pastSpace(position: number): number {
    for (;;) {
      const { piece } = this
      const { length } = piece
      let at = position - this.base
      while (at < length) {
        // Mostly the indentation of a line.
        const code = piece.charCodeAt(at)
        if (code !== 32 && !isSpace(code)) {
          this.code = code
          return at + this.base
        }
        at++
      }
      position = at + this.base
      if (this.at(position) < 0) {
        this.code = -1
        return position
      }
    }
  }

  /** The first position from here on that ends a string or is special in it. */
  pastLetters(position: number): number {
    for (;;) {
      const { piece } = this
      const { length } = piece
      let at = position - this.base
      while (at < length) {
        const code = piece.charCodeAt(at)
        if (code === 34 || code === 92 || code < 32) break
        at++
      }
      position = at + this.base
      if (at < length || this.at(position) < 0) return position
    }
  }

  /** The character at a position, or -1 behind the end. Never goes back before where it was opened. */
  at(position: number): number {
    if (position >= this.end && !this.extend(position)) return -1
    return this.piece.charCodeAt(position - this.base)
  }

  /** Where the next `text` starts, or the end of everything. */
  find(text: string, position: number): number {
    for (;;) {
      const at = this.piece.indexOf(text, position - this.base)
      if (at >= 0) return at + this.base
      if (!this.extend(this.end)) return this.end
    }
  }

  private extend(position: number): boolean {
    const text = this.text!
    if (position >= text.length) return false
    const end = Math.min(
      text.length,
      Math.max(position + 1, this.end + Math.max(256, this.piece.length))
    )
    this.piece += text.slice(this.end, end)
    this.end = end
    return true
  }

  /** Lets go of the text, which can be a large one. */
  close(): void {
    this.piece = ''
    this.end = 0
    this.text = undefined
  }

  /** Whether a quoted text without anything special in it starts at a position. */
  hasQuoted(text: string, position: number): boolean {
    const { piece } = this
    const at = position - this.base
    // Behind the end of the piece it is not found, and is read the longer way.
    return (
      piece.charCodeAt(at + text.length + 1) === 34 &&
      piece.charCodeAt(at) === 34 &&
      piece.startsWith(text, at + 1)
    )
  }

  slice(from: number, to: number): string {
    if (to > this.end) this.extend(to - 1)
    return this.piece.slice(from - this.base, to - this.base)
  }
}

/**
 * The numbers that one reader of a tape gave to entries. They stay with their entries when the file
 * changes. Each reader has its own, so that several can share a tape.
 */
export class Tags {
  private column: Int32Array<ArrayBuffer>
  /** The numbers of entries that are gone, until the reader has seen to them. */
  lost = new Int32Array(16)
  lostCount = 0

  constructor(private readonly tape: { readonly count: number }) {
    this.column = new Int32Array(tape.count + (tape.count >> 3) + 16).fill(NONE)
  }

  /** The number of an entry, or {@link NONE}. */
  of(entry: number): number {
    return this.column[entry]!
  }

  set(entry: number, tag: number): void {
    this.column[entry] = tag
  }

  /** Writes down where the entry of every number is now, from the entry `first` on. */
  locate(places: Int32Array, first: number): void {
    const { column, tape } = this
    for (let at = first; at < tape.count; at++) if (column[at] !== NONE) places[column[at]!] = at
  }

  /**
   * Puts `count` entries in the place of those from `first` to `end`, before the tape does.
   * `origins` has the old entry that each of them stands for, and `moved` room for as many tags.
   */
  splice(first: number, end: number, count: number, origins: Int32Array, moved: Int32Array): void {
    const all = this.tape.count
    const next = first + count
    if (all + next - end > this.column.length) this.column = grown(this.column, all + next - end)
    const { column } = this
    for (let at = 0; at < count; at++) {
      const origin = origins[at]!
      moved[at] = NONE
      if (origin === NONE) continue
      moved[at] = column[origin]!
      column[origin] = NONE
    }
    // Nothing stands for what is left.
    for (let at = first; at < end; at++) {
      if (column[at] === NONE) continue
      if (this.lostCount === this.lost.length) this.lost = grown(this.lost, this.lostCount + 1)
      this.lost[this.lostCount++] = column[at]!
    }
    if (next !== end) column.copyWithin(next, end, all)
    for (let at = 0; at < count; at++) column[first + at] = moved[at]!
  }
}

export interface Damage {
  /** The container whose members were read again, or {@link NONE} if that was the whole file. */
  container: number
  /** The members that are new, as they are now. */
  first: number
  end: number
  /** Only values are new. The same entries are in the same places. */
  isSameShape: boolean
  /** A single member is new, and has the name of the old one. */
  isOneValue: boolean
  /** How many entries and comments there are more than before, unless the whole file is new. */
  grown: number
  grownComments: number
}

export class Tape<T extends Source = Text> {
  readonly comments = new CommentRanges()
  private readonly pending = new CommentRanges()
  commentsChanged = false
  private entries = new Columns(0)
  private fresh = new Columns(64)
  private readonly reader = new Reader()
  /** Where the text is broken, or {@link NONE}. The entries are those from before. */
  brokenFrom = NONE
  brokenTo = NONE
  /** The last text that could be read, and where its entries were, while the text is broken. */
  private last: { text: T; start: Int32Array; length: Int32Array } | undefined
  /** The first thing that is wrong with a text that cannot be read. */
  problem = 0
  /** The container that is being read. */
  private owner = NONE
  /**
   * For each name, the last one that was the first in it, and the last one that came behind it.
   * Files repeat the same few groups, so most names are known before they are read. The first two
   * places are for what has no name.
   */
  private following = new Int32Array(256)
  /** For each name, the member of the last object that was visited and has it, until the next edit. */
  private members = new Int32Array(0)
  private visited = NONE
  /** The numbers that readers gave to entries. */
  private tags: Tags[] = []
  /** The old entry that each one that was read stands for, and room for the tags of these. */
  private origins = new Int32Array(0)
  private moved = new Int32Array(0)
  /** Texts and numbers that the last edit changed, and by how much they grew. */
  private leaves = new Int32Array(16)
  private growth = new Int32Array(16)
  readonly damage: Damage = {
    container: NONE,
    first: 0,
    end: 0,
    isSameShape: false,
    isOneValue: false,
    grown: 0,
    grownComments: 0
  }

  constructor(
    public text: T,
    readonly strings: Strings
  ) {
    if (!this.readAll()) this.brokenFrom = 0
    this.reader.close()
  }

  get isBroken(): boolean {
    return this.brokenFrom !== NONE
  }

  get count(): number {
    return this.entries.count
  }

  kind(entry: number): number {
    return this.entries.kind[entry]!
  }

  start(entry: number): number {
    return this.entries.start[entry]!
  }

  end(entry: number): number {
    return this.entries.start[entry]! + this.entries.length[entry]!
  }

  /** Where the key of a member starts, or an item. */
  memberStart(entry: number): number {
    return this.entries.start[entry]! - this.entries.keyBack[entry]!
  }

  /** The key as a number of {@link strings}, or -1 for items. */
  key(entry: number): number {
    return this.entries.key[entry]!
  }

  keyText(entry: number): string {
    const key = this.entries.key[entry]!
    return key < 0 ? '' : this.strings.text(key)
  }

  /** Room for the numbers of another reader, until {@link removeTags}. */
  addTags(): Tags {
    const tags = new Tags(this)
    this.tags.push(tags)
    return tags
  }

  removeTags(tags: Tags): void {
    this.tags = this.tags.filter(other => other !== tags)
  }

  /** The first entry behind a value and everything in it. */
  after(entry: number): number {
    return entry + this.entries.size[entry]!
  }

  /** Loops as `for (let at = entry + 1; at < tape.after(entry); at = tape.after(at))`. */
  child(entry: number, key: number): number {
    if (key < 0 || this.entries.kind[entry] !== OBJECT) return NONE
    const { size } = this.entries
    const end = entry + size[entry]!
    // The game uses the last one of two members with the same name.
    let found = NONE
    for (let at = entry + 1; at < end; at += size[at]!) if (this.entries.key[at] === key) found = at
    return found
  }

  named(entry: number, name: string): number {
    return entry === NONE ? NONE : this.child(entry, this.strings.find(name))
  }

  /** Takes down where the members of an object are, for {@link has}. */
  visit(entry: number): void {
    const { key, size } = this.entries
    if (this.strings.size > this.members.length)
      this.members = grown(this.members, this.strings.size)
    const { members } = this
    this.visited = entry
    // The game uses the last one of two members with the same name.
    const end = this.after(entry)
    for (let at = entry + 1; at < end; at += size[at]!) members[key[at]!] = at
  }

  /** Whether the object that was visited last has a member with a name. */
  has(key: number): boolean {
    return this.entries.parent[this.members[key]!] === this.visited
  }

  /** The last member of a container, or the last one before another. */
  lastOf(entry: number, before = this.after(entry)): number {
    let last = NONE
    for (let at = entry + 1; at < before; at = this.after(at)) last = at
    return last
  }

  childCount(entry: number): number {
    let count = 0
    const end = this.after(entry)
    for (let at = entry + 1; at < end; at = this.after(at)) count++
    return count
  }

  /** The smallest container around an entry, or {@link NONE} for the outermost value. */
  parent(entry: number): number {
    return this.entries.parent[entry]!
  }

  /** The place of an entry among its siblings. */
  indexOf(entry: number): number {
    const { size, parent } = this.entries
    let index = 0
    for (let at = parent[entry]! + 1; at < entry; at += size[at]!) index++
    return index
  }

  /** With `isIntact`, what it was in the last text that could be read. */
  source(entry: number, isIntact = false): string {
    return this.within(entry, isIntact, 0)
  }

  private within(entry: number, isIntact: boolean, inset: number): string {
    const { last } = this
    const { start, length } = (isIntact && last) || this.entries
    const from = start[entry]! + inset
    const to = start[entry]! + length[entry]! - inset
    // Where the text is broken, there may be nothing left of it.
    return to <= from ? '' : ((isIntact && last) || this).text.slice(from, to)
  }

  /** The text of a string, or null for anything else. `isIntact` is that of {@link source}. */
  string(entry: number, isIntact = false): string | null {
    if (entry === NONE || this.entries.kind[entry] !== STRING) return null
    const inner = this.within(entry, isIntact, 1)
    if (!inner.includes('\\')) return inner
    try {
      return unescapeString(inner)
    } catch {
      // What is left can also end within an escape.
      return inner
    }
  }

  /** The value with everything in it. For small ones, such as the selected component. */
  value(entry: number): unknown {
    const kind = this.kind(entry)
    if (kind === STRING) return this.string(entry)
    if (kind === LITERAL) return JSON.parse(this.source(entry))
    const end = this.after(entry)
    if (kind === ARRAY) {
      const items: unknown[] = []
      for (let at = entry + 1; at < end; at = this.after(at)) items.push(this.value(at))
      return items
    }
    const members: Record<string, unknown> = {}
    for (let at = entry + 1; at < end; at = this.after(at)) {
      const key = this.keyText(at)
      const value = this.value(at)
      if (key === '__proto__')
        Object.defineProperty(members, key, {
          value,
          configurable: true,
          enumerable: true,
          writable: true
        })
      else members[key] = value
    }
    return members
  }

  /** The JSON pointer of an entry. */
  pointer(entry: number): string {
    const { key, parent } = this.entries
    let pointer = ''
    for (let at = entry; parent[at] !== NONE; at = parent[at]!)
      pointer = `/${key[at]! < 0 ? this.indexOf(at) : escaped(this.keyText(at))}${pointer}`
    return pointer
  }

  /** The JSON pointers of some entries in the order of the file, each found from the last one. */
  pointers(entries: readonly number[]): string[] {
    const found: string[] = []
    const visit = (entry: number, pointer: string) => {
      if (entries[found.length] === entry) found.push(pointer)
      const end = this.after(entry)
      const isList = this.kind(entry) === ARRAY
      let index = 0
      for (let at = entry + 1; at < end; at = this.after(at), index++) {
        const next = entries[found.length]
        if (next === undefined || next >= end) return
        if (next < this.after(at))
          visit(at, `${pointer}/${isList ? index : escaped(this.keyText(at))}`)
      }
    }
    if (entries.length) visit(0, '')
    return found
  }

  /** The entry at a JSON pointer, or {@link NONE}. */
  find(pointer: string): number {
    let at = NONE
    this.findAll([pointer], (entry, isThere) => {
      if (isThere) at = entry
    })
    return at
  }

  /**
   * Finds the entries of many JSON pointers, which is fastest in the order of the file. If one leads
   * to nothing, `found` gets the last entry on the way there.
   */
  findAll(
    pointers: Iterable<string>,
    found: (entry: number, isThere: boolean, pointer: string) => void
  ): void {
    if (!this.count) return
    const { parent, size } = this.entries
    /** The way to the last entry. The next one often has the same groups around it. */
    const path = ['']
    const way = [0]
    const indices = [0]
    for (const pointer of pointers) {
      let depth = path.length
      let from = path[depth - 1]!.length
      while (
        depth > 1 &&
        (pointer.length <= from || pointer[from] !== '/' || !pointer.startsWith(path[depth - 1]!))
      ) {
        path.pop()
        from = path[--depth - 1]!.length
      }
      let entry = way[depth - 1]!
      while (from < pointer.length) {
        const slash = pointer.indexOf('/', from + 1)
        const to = slash < 0 ? pointer.length : slash
        let name = pointer.slice(from + 1, to)
        const end = entry + size[entry]!
        let at = NONE
        if (pointer[from] !== '/') break
        if (this.kind(entry) === ARRAY) {
          const index = /^\d+$/.test(name) ? Number(name) : Infinity
          // From the item before it, if that was the last one here.
          const isBehind = parent[way[depth]!] === entry && indices[depth]! <= index
          let place = isBehind ? indices[depth]! : 0
          for (at = isBehind ? way[depth]! : entry + 1; at < end && place < index; place++)
            at += size[at]!
          if (at >= end) break
          indices[depth] = index
        } else {
          if (name.includes('~')) {
            if (/~(?![01])/.test(name)) break
            name = name.replaceAll('~1', '/').replaceAll('~0', '~')
          }
          const id = this.strings.find(name)
          // Most of the time, this is another member of an object that was visited already.
          if (parent[this.members[id]!] !== entry) this.visit(entry)
          at = this.members[id]!
          if (parent[at] !== entry) break
        }
        way[depth++] = entry = at
        // The whole one, mostly, which needs no copy.
        path.push(pointer.slice(0, to))
        from = to
      }
      found(entry, from >= pointer.length, pointer)
    }
  }

  /** The innermost entry around a position, or {@link NONE}. */
  entryAt(position: number): number {
    let low = 0
    let high = this.count
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.memberStart(middle) <= position) low = middle + 1
      else high = middle
    }
    // The last one that starts before it, or something around that.
    let entry = low - 1
    while (entry !== NONE && this.end(entry) < position) entry = this.parent(entry)
    return entry
  }

  /**
   * Follows an edit. Returns false if the text is broken there. {@link damage} says what is new.
   */
  update(text: T, changes: readonly Span[]): boolean {
    const isRead = this.read(text, changes)
    this.reader.close()
    return isRead
  }

  private read(text: T, changes: readonly Span[]): boolean {
    this.commentsChanged = false
    const { text: before } = this
    const delta = text.length - before.length
    this.text = text
    if (!changes.length) return !this.isBroken
    if (!this.isBroken && this.count && this.updateLeaves(changes)) return true
    let { from } = changes[0]!
    let { to } = changes[changes.length - 1]!
    if (!this.isBroken && this.count && this.updateOuterTrivia(from, to, delta, before.length))
      return true
    if (this.isBroken) {
      // Everything since the last text that could be read is new.
      from = Math.min(this.brokenFrom, from)
      to = Math.max(this.brokenTo, to)
    }
    if (this.count) {
      let container = this.containerAround(from, to)
      let first = from
      let last = to
      while (container !== NONE) {
        if (this.readMembers(container, first, last, delta)) {
          this.brokenFrom = this.brokenTo = NONE
          this.last = undefined
          return true
        }
        // Its brackets do not match any more, so whatever is around it has to be read.
        first = Math.min(first, this.start(container))
        last = Math.max(last, this.end(container))
        container = this.parent(container)
      }
    }
    if (this.readAll()) return true
    if (!this.isBroken) {
      const { start, length, count } = this.entries
      this.last = { text: before, start: start.slice(0, count), length: length.slice(0, count) }
    }
    this.shift(from, to, delta)
    this.comments.shiftAround(from, to, delta)
    this.brokenFrom = from
    this.brokenTo = to + delta
    return false
  }

  /**
   * Follows changes within texts and numbers, which leave every entry in its place. Changes nothing
   * and returns false if there is anything else among them.
   */
  private updateLeaves(changes: readonly Span[]): boolean {
    const { entries, reader } = this
    const { kind, start, length, size, parent, count } = entries
    let leaves = 0
    let delta = 0
    let at = 0
    for (let index = 0; index < changes.length;) {
      const { from } = changes[index]!
      // Goes past everything before the change, and into what is around it.
      for (; at < count; at++) {
        while (at < count) {
          const end = start[at]! + length[at]!
          if (end > from || (end === from && kind[at]! > ARRAY)) break
          at += size[at]!
        }
        if (at === count || start[at]! > from) return false
        if (kind[at]! > ARRAY) break
      }
      if (at === count) return false
      const end = start[at]! + length[at]!
      let added = 0
      for (; index < changes.length && changes[index]!.from <= end; index++) {
        const { from, to, insert } = changes[index]!
        if (to > end) return false
        added += insert.length - (to - from)
      }
      const begin = start[at]! + delta
      const close = begin + length[at]! + added
      // A number ends with what comes behind it.
      reader.open(this.text, begin, Math.min(close + 1, this.text.length))
      const isString = kind[at] === STRING
      const stop = isString ? this.readString(begin) : this.readLiteral(begin)
      if (stop !== close) return false
      if (leaves === this.leaves.length) {
        this.leaves = grown(this.leaves, leaves * 2)
        this.growth = grown(this.growth, leaves * 2)
      }
      this.leaves[leaves] = at
      this.growth[leaves++] = added
      delta += added
      at++
    }
    const first = this.leaves[0]!
    let sum = 0
    for (let index = 0; index < leaves; index++) {
      const leaf = this.leaves[index]!
      const grown = this.growth[index]!
      if (sum) start[leaf]! += sum
      if (grown) this.comments.growAfter(start[leaf]! + length[leaf]!, grown)
      const next = index + 1 < leaves ? this.leaves[index + 1]! : count
      sum += grown
      if (sum) for (let at = leaf + 1; at < next; at++) start[at]! += sum
      if (grown) for (let up = leaf; up !== NONE; up = parent[up]!) length[up]! += grown
    }
    const last = this.leaves[leaves - 1]!
    // The smallest container around all of them, and its members that have one of them inside.
    let container = parent[first]!
    while (container !== NONE && container + size[container]! <= last)
      container = parent[container]!
    let from = first
    while (parent[from] !== container) from = parent[from]!
    let to = last
    while (parent[to] !== container) to = parent[to]!
    const { damage } = this
    damage.container = container
    damage.first = from
    damage.end = to + size[to]!
    damage.isOneValue = from === to
    damage.isSameShape = true
    damage.grown = damage.grownComments = 0
    return true
  }

  /**
   * Follows changes strictly before or after the root value (whitespace and comments, such as
   * leading transformer comments) without re-parsing the JSON body.
   */
  private updateOuterTrivia(
    from: number,
    to: number,
    delta: number,
    beforeLength: number
  ): boolean {
    const { entries, reader } = this
    const rootStart = entries.start[0]!
    const rootEnd = rootStart + entries.length[0]!
    if (to <= rootStart) {
      const nextRoot = rootStart + delta
      this.pending.count = 0
      reader.open(this.text, 0, Math.min(this.text.length, nextRoot + 1))
      if (this.skip(0) !== nextRoot) return false
      if (delta) {
        const { start, count } = entries
        for (let at = 0; at < count; at++) start[at]! += delta
      }
      const commentsBefore = this.comments.count
      this.commentsChanged = this.comments.splice(0, rootStart, delta, this.pending)
      const grownComments = this.comments.count - commentsBefore
      const { damage } = this
      damage.container = grownComments ? NONE : 0
      damage.first = 0
      damage.end = 0
      damage.isOneValue = false
      damage.isSameShape = true
      damage.grown = 0
      damage.grownComments = grownComments
      return true
    }
    if (from >= rootEnd) {
      this.pending.count = 0
      reader.open(this.text, rootEnd, this.text.length)
      if (this.skip(rootEnd) !== this.text.length) return false
      const commentsBefore = this.comments.count
      this.commentsChanged = this.comments.splice(rootEnd, beforeLength, delta, this.pending)
      const grownComments = this.comments.count - commentsBefore
      const { damage } = this
      damage.container = grownComments ? NONE : 0
      damage.first = 0
      damage.end = 0
      damage.isOneValue = false
      damage.isSameShape = true
      damage.grown = 0
      damage.grownComments = grownComments
      return true
    }
    return false
  }

  /** The smallest container whose brackets are both outside of a range. */
  private containerAround(from: number, to: number): number {
    const { entries } = this
    let found = NONE
    let at = 0
    let end = this.count
    while (at < end) {
      const start = entries.start[at]!
      if (start >= from) break
      if (start + entries.length[at]! <= to || entries.kind[at]! > ARRAY) {
        at += entries.size[at]!
        continue
      }
      found = at
      end = at + entries.size[at]!
      at++
    }
    return found
  }

  private readMembers(container: number, from: number, to: number, delta: number): boolean {
    const { entries, fresh, reader } = this
    const { size, start, length } = entries
    const end = this.after(container)
    // Skips the members that end before the change. One that touches it may have become longer.
    let first = container + 1
    let position = start[container]! + 1
    let isFirst = true
    while (first < end && start[first]! + length[first]! < from) {
      position = start[first]! + length[first]!
      isFirst = false
      first += size[first]!
    }
    let next = first
    // Items whose start was lost in broken text are at the end of it, where nothing else has to be.
    const behind = this.isBroken ? to + 1 : to
    while (next < end && this.memberStart(next) < behind) next += size[next]!
    const close = start[container]! + length[container]! - 1 + delta
    const isObject = entries.kind[container] === OBJECT
    const isResync = (at: number) => {
      while (next < end && this.memberStart(next) + delta < at) next += size[next]!
      return next < end && this.memberStart(next) + delta === at
    }
    fresh.count = 0
    this.pending.count = 0
    this.owner = NONE
    reader.open(this.text, position)
    let named = container
    while (named !== NONE && entries.key[named]! < 0) named = entries.parent[named]!
    const around = named === NONE ? NONE : entries.key[named]!
    const stop = this.readBody(isObject, position, isFirst, 0, around, isResync)
    if (stop < 0 || (this.stoppedAtClose && stop !== close + 1)) return false
    if (this.stoppedAtClose) next = end
    const { count } = this.comments
    this.commentsChanged = this.comments.splice(position, stop - delta, delta, this.pending)
    this.damage.grownComments = this.comments.count - count
    this.replace(container, first, next, delta)
    return true
  }

  /** Puts the entries that were read into their place. */
  private replace(container: number, first: number, next: number, delta: number): void {
    const { entries, fresh, damage } = this
    damage.isSameShape = this.hasSameShape(first, next)
    this.members.fill(0)
    damage.isOneValue =
      first < next &&
      fresh.count > 0 &&
      this.after(first) === next &&
      fresh.size[0] === fresh.count &&
      entries.key[first] === fresh.key[0]
    // With the same shape, everything stands for what had its place.
    if (!damage.isSameShape) this.followTags(first, next)
    // The start of everything behind the change moves, and all containers around it grow.
    const grown = fresh.count - (next - first)
    for (let at = container; at !== NONE; at = entries.parent[at]!) {
      entries.length[at]! += delta
      entries.size[at]! += grown
    }
    // The sizes are new already, but not what is behind them.
    entries.splice(first, next, fresh)
    const { start, parent, count } = entries
    const end = first + fresh.count
    // What was read knows its place only among itself.
    for (let at = first; at < end; at++)
      parent[at] = parent[at] === NONE ? container : parent[at]! + first
    if (delta) for (let at = end; at < count; at++) start[at]! += delta
    if (grown) for (let at = end; at < count; at++) if (parent[at]! >= next) parent[at]! += grown
    damage.container = container
    damage.first = first
    damage.end = end
    damage.grown = grown
  }

  /** Lets readers keep the numbers of entries whose place others take. */
  private followTags(first: number, next: number): void {
    const { tags } = this
    const { count } = this.fresh
    if (!tags.length) return
    if (this.origins.length < count) {
      this.origins = new Int32Array(count + (count >> 3))
      this.moved = new Int32Array(this.origins.length)
    }
    this.origins.fill(NONE, 0, count)
    this.adopt(first, next, 0, count)
    for (let at = 0; at < tags.length; at++)
      tags[at]!.splice(first, next, count, this.origins, this.moved)
  }

  private hasSameShape(first: number, next: number): boolean {
    const { entries, fresh } = this
    if (fresh.count !== next - first) return false
    for (let at = 0; at < fresh.count; at++)
      if (
        entries.kind[first + at] !== fresh.kind[at] ||
        entries.key[first + at] !== fresh.key[at] ||
        entries.size[first + at] !== fresh.size[at]
      )
        return false
    return true
  }

  /**
   * Finds the old entries that new ones stand for: a member with the same name, a
   * member that was renamed, or an item in the same place.
   */
  private adopt(first: number, end: number, freshFirst: number, freshEnd: number): void {
    const { entries, fresh } = this
    if (first >= end || freshFirst >= freshEnd) return
    if (entries.key[first]! < 0) {
      let before = 0
      let after = 0
      for (let at = first; at < end; at += entries.size[at]!) before++
      for (let at = freshFirst; at < freshEnd; at += fresh.size[at]!) after++
      let at = first
      let freshAt = freshFirst
      // The same number of items are the same items. Otherwise those that look the same are.
      while (at < end && freshAt < freshEnd) {
        if (before > after && !this.looksSame(at, freshAt)) {
          at += entries.size[at]!
          before--
        } else if (after > before && !this.looksSame(at, freshAt)) {
          freshAt += fresh.size[freshAt]!
          after--
        } else {
          this.adoptOne(at, freshAt)
          at += entries.size[at]!
          freshAt += fresh.size[freshAt]!
        }
      }
      return
    }
    let orphan = NONE
    let orphans = 0
    // They are mostly in the same order, so each is right behind the last one.
    let hint = first
    let searches = 0
    let places: Map<number, number> | undefined
    for (let freshAt = freshFirst; freshAt < freshEnd; freshAt += fresh.size[freshAt]!) {
      const key = fresh.key[freshAt]!
      let at = hint
      if (at >= end || entries.key[at] !== key)
        if (++searches <= MOST_SEARCHES) {
          at = first
          while (at < end && entries.key[at] !== key) at += entries.size[at]!
        } else {
          if (!places) {
            places = new Map()
            for (let at = first; at < end; at += entries.size[at]!) places.set(entries.key[at]!, at)
          }
          at = places.get(key) ?? end
        }
      if (at < end && entries.key[at] === key) {
        this.adoptOne(at, freshAt)
        entries.key[at] = ADOPTED
        hint = at + entries.size[at]!
      } else {
        orphan = freshAt
        orphans++
      }
    }
    if (orphans !== 1) return
    let renamed = NONE
    for (let at = first; at < end; at += entries.size[at]!) {
      if (entries.key[at] === ADOPTED) continue
      if (renamed !== NONE) return
      renamed = at
    }
    if (renamed !== NONE && entries.kind[renamed] === fresh.kind[orphan])
      this.adoptOne(renamed, orphan)
  }

  private looksSame(at: number, freshAt: number): boolean {
    const { entries, fresh } = this
    if (entries.kind[at] !== fresh.kind[freshAt] || entries.size[at] !== fresh.size[freshAt])
      return false
    if (entries.length[at] !== fresh.length[freshAt]) return false
    for (let index = 1; index < entries.size[at]!; index++)
      if (entries.key[at + index] !== fresh.key[freshAt + index]) return false
    return true
  }

  private adoptOne(at: number, freshAt: number): void {
    const { entries, fresh } = this
    this.origins[freshAt] = at
    if (entries.kind[at] === fresh.kind[freshAt])
      this.adopt(at + 1, at + entries.size[at]!, freshAt + 1, freshAt + fresh.size[freshAt]!)
  }

  /** Reads the whole text. */
  private readAll(): boolean {
    const { fresh, reader, entries } = this
    fresh.count = 0
    // A guess that most files need to grow from once at most.
    fresh.reserve(this.count + (this.count >> 4) || this.text.length >> 5)
    this.pending.count = 0
    this.owner = NONE
    reader.open(this.text, 0, this.text.length)
    let position = this.skip(0)
    if (position >= 0) position = this.readValue(position, 0, NONE, 0, NONE)
    if (position >= 0) position = this.skip(position)
    if (position !== this.text.length) {
      this.problem = position < 0 ? ~position : position
      return false
    }
    this.followTags(0, entries.count)
    this.commentsChanged = !!(this.comments.count || this.pending.count)
    this.comments.take(this.pending)
    // The next edits need little room, so the old entries are let go.
    this.fresh = new Columns(64)
    fresh.trim()
    this.entries = fresh
    this.members.fill(0)
    this.brokenFrom = this.brokenTo = NONE
    this.last = undefined
    this.damage.container = NONE
    this.damage.first = 0
    this.damage.end = this.entries.count
    this.damage.isSameShape = false
    return true
  }

  /** Moves the entries of a text that cannot be read, so that the intact ones stay usable. */
  private shift(from: number, to: number, delta: number): void {
    const { start, length, count } = this.entries
    for (let at = 0; at < count; at++) {
      const begin = start[at]!
      const end = begin + length[at]!
      const nextBegin = begin <= from ? begin : begin >= to ? begin + delta : from
      const nextEnd = end <= from ? end : end >= to ? end + delta : to + delta
      start[at] = nextBegin
      length[at] = Math.max(0, nextEnd - nextBegin)
    }
  }

  // Reading. Positions are where to go on, or `~position` for text that is not JSON there.

  private stoppedAtClose = false

  private skip(position: number, previous = NONE): number {
    position = this.reader.pastSpace(position)
    return this.reader.code === 47 ? this.skipComments(position, previous) : position
  }

  /** Apart from {@link skip}, which is small enough for the browser to copy it to where it is used. */
  private skipComments(position: number, previous: number): number {
    const { reader } = this
    const isBlank = (at: number) => reader.at(at) === 32 || reader.at(at) === 9
    while (reader.code === 47) {
      const start = position
      let tag = 0
      const code = reader.at(position + 1)
      if (code === 47) {
        if (previous !== NONE) {
          let at = start
          while (at > previous && (isBlank(at - 1) || reader.at(at - 1) === 44)) at--
          if (at === previous) {
            // A disabled property gets its own row even after another member.
            at = start + 2
            while (isBlank(at)) at++
            if (reader.at(at) !== 34) tag = TRAILING
          }
        }
        position = reader.find('\n', position + 2)
      } else if (code === 42) {
        const end = reader.find('*/', position + 2)
        if (end === this.text.length) return ~end
        // Searching for a newline past the delimiter can read the entire unchanged suffix.
        for (let at = position + 2; at < end; at++)
          if (reader.at(at) === 10) {
            tag = MULTILINE
            break
          }
        position = end + 2
      } else return ~position
      this.pending.push(start, position, tag)
      position = reader.pastSpace(position)
    }
    return position
  }

  /** Reads the members of a container up to its bracket, or to one that is known already. */
  private readBody(
    isObject: boolean,
    position: number,
    isFirst: boolean,
    level: number,
    around: number,
    isKnown?: (at: number) => boolean
  ): number {
    const { reader } = this
    const close = isObject ? 125 : 93
    let needsComma = !isFirst
    let previous = isFirst ? NONE : position
    let place = around * 2 + 2
    for (;;) {
      position = this.skip(position, previous)
      if (position < 0) return position
      const { code } = reader
      if (code === close) {
        this.stoppedAtClose = true
        return position + 1
      }
      if (needsComma) {
        if (code !== 44) return ~position
        position++
        needsComma = false
        continue
      }
      if (isKnown?.(position)) {
        this.stoppedAtClose = false
        return position
      }
      if (isObject) {
        const start = position
        let key = this.following[place]!
        const name = this.strings.text(key)
        if (reader.hasQuoted(name, position)) position += name.length + 2
        else {
          position = this.readString(position)
          if (position < 0) return position
          key = this.keyOf(reader.slice(start + 1, position - 1), place)
        }
        place = key * 2 + 3
        if (reader.at(position) !== 58) {
          position = this.skip(position)
          if (position < 0) return position
          if (reader.at(position) !== 58) return ~position
        }
        // Mostly a single space.
        if (reader.at(++position) === 32) position++
        position = this.skip(position)
        if (position < 0) return position
        position = this.readValue(position, position - start, key, level + 1, around)
      } else position = this.readValue(position, 0, NONE, level + 1, around)
      if (position < 0) return position
      previous = position
      if (reader.at(position) === 44) position++
      else needsComma = true
    }
  }

  /** The number of a name that comes in a `place` where another one was expected. */
  private keyOf(inner: string, place: number): number {
    const isPlain = !inner.includes('\\')
    let key = isPlain ? this.strings.find(inner) : NONE
    // A name of its own, because a part of the text would keep all of it.
    if (key < 0) key = this.strings.id(unescapeString(inner))
    if (isPlain) this.following[place] = key
    if (key * 2 + 4 > this.following.length) this.following = grown(this.following, key * 2 + 4)
    return key
  }

  /** Reads the value whose first character {@link skip} has stopped at. */
  private readValue(
    position: number,
    keyBack: number,
    key: number,
    level: number,
    around: number
  ): number {
    const { reader, fresh } = this
    const start = position
    const { code } = reader
    const { owner } = this
    let entry: number
    if (code === 123 || code === 91) {
      if (level > MOST_LEVELS) return ~position
      entry = fresh.push(code === 123 ? OBJECT : ARRAY, start, keyBack, key, owner)
      this.owner = entry
      position = this.readBody(code === 123, position + 1, true, level, key < 0 ? around : key)
      this.owner = owner
    } else if (code === 34) {
      entry = fresh.push(STRING, start, keyBack, key, owner)
      position = this.readString(position)
    } else {
      entry = fresh.push(LITERAL, start, keyBack, key, owner)
      position = this.readLiteral(position)
    }
    if (position < 0) return position
    fresh.length[entry] = position - start
    fresh.size[entry] = fresh.count - entry
    return position
  }

  private readString(position: number): number {
    const { reader } = this
    if (reader.at(position++) !== 34) return ~(position - 1)
    for (;;) {
      position = reader.pastLetters(position)
      const code = reader.at(position++)
      if (code === 34) return position
      if (code === 92) {
        const next = reader.at(position++)
        if (next === 117) {
          for (let digit = 0; digit < 4; digit++)
            if (!isHex(reader.at(position++))) return ~(position - 1)
        } else if (!isEscape(next)) return ~(position - 1)
      } else return ~(position - 1)
    }
  }

  private readLiteral(position: number): number {
    const start = position
    const { reader } = this
    let code = reader.at(position)
    // Most of them are plain numbers. Only a zero cannot have another digit behind it.
    if (code === 48) code = reader.at(++position)
    else while (code >= 48 && code <= 57) code = reader.at(++position)
    if (code === 46 && position > start) {
      const point = position
      do code = reader.at(++position)
      while (code >= 48 && code <= 57)
      if (position === point + 1) return ~start
    }
    const plain = position
    // Letters, digits and the signs of numbers.
    while (
      (code >= 48 && code <= 57) ||
      (code >= 97 && code <= 122) ||
      code === 45 ||
      code === 46 ||
      code === 43 ||
      code === 69
    )
      code = reader.at(++position)
    if (position === plain && position > start) return position
    return position > start && LITERALS.test(reader.slice(start, position)) ? position : ~start
  }
}

const LITERALS = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?)$/
const isHex = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)
/** `"`, `/`, `\`, `b`, `f`, `n`, `r` and `t`. */
const isEscape = (code: number) =>
  code === 34 ||
  code === 47 ||
  code === 92 ||
  code === 98 ||
  code === 102 ||
  code === 110 ||
  code === 114 ||
  code === 116

function unescapeString(inner: string): string {
  return JSON.parse(`"${inner}"`) as string
}
