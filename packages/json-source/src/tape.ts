import { CommentRanges, MULTILINE, TRAILING } from './commentRanges'
import { grown } from '@salpland/columns'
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

/** Every name once, as a small number. */
export interface Names {
  id(name: string): number
  /** The number of a name, or -1 if nothing had it so far. */
  find(name: string): number
  text(id: number): string
}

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

class Columns {
  kind = new Uint8Array(64)
  start = new Int32Array(64)
  length = new Int32Array(64)
  /** Entries up to the next sibling, itself included. */
  size = new Int32Array(64)
  /** The container around it, or {@link NONE}. */
  parent = new Int32Array(64)
  /** From the start of the key to the start of the value, or 0 without a key. */
  keyBack = new Int32Array(64)
  key = new Int32Array(64)
  /**
   * What the owner of the tape made of the entry. Stays with it when the file changes. Empty as long
   * as nothing owns one.
   */
  node = new Int32Array(0)
  count = 0

  reserve(count: number): void {
    if (count <= this.kind.length) return
    const length = Math.max(count, this.kind.length * 2)
    this.kind = grown(this.kind, length)
    for (const name of ['start', 'length', 'size', 'parent', 'keyBack', 'key'] as const)
      this[name] = grown(this[name], length)
    if (this.node.length) this.node = grown(this.node, length)
  }

  addOwners(): void {
    this.node = new Int32Array(this.kind.length).fill(NONE)
  }

  push(kind: number, start: number, keyBack: number, key: number, parent: number): number {
    const at = this.count++
    if (at === this.kind.length) this.reserve(this.count)
    this.kind[at] = kind
    this.start[at] = start
    this.parent[at] = parent
    this.keyBack[at] = keyBack
    this.key[at] = key
    if (this.node.length) this.node[at] = NONE
    return at
  }

  /** Puts all entries of `from` in the place of those from `first` to `end`. */
  splice(first: number, end: number, from: Columns): void {
    const { count } = this
    const next = first + from.count
    this.reserve(count + next - end)
    for (const name of [
      'kind',
      'start',
      'length',
      'size',
      'parent',
      'keyBack',
      'key',
      'node'
    ] as const) {
      const column = this[name]
      if (!column.length) continue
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

  /** The first position from here on without white space. */
  pastSpace(position: number): number {
    for (;;) {
      const { piece } = this
      const { length } = piece
      let at = position - this.base
      while (at < length && isSpace(piece.charCodeAt(at))) at++
      position = at + this.base
      if (at < length || this.at(position) < 0) return position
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

  slice(from: number, to: number): string {
    if (to > this.end) this.extend(to - 1)
    return this.piece.slice(from - this.base, to - this.base)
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
  /** Entries are somewhere else now, or something else has their place. */
  hasMoved: boolean
}

export class Tape<T extends Source = Text> {
  readonly comments?: CommentRanges
  private readonly pending?: CommentRanges
  commentsChanged = false
  private entries = new Columns()
  private fresh = new Columns()
  private readonly reader = new Reader()
  /** Where the text is broken, or {@link NONE}. The entries are those from before. */
  brokenFrom = NONE
  brokenTo = NONE
  /** The first thing that is wrong with a text that cannot be read. */
  problem = 0
  /** What owned the entries that disappeared with the last update. */
  lost = new Int32Array(16)
  lostCount = 0
  /** The container that is being read. */
  private owner = NONE
  private hasOwners = false
  /** The last edit changed only the value of one member. */
  private isOneValue = false
  /** Texts and numbers that the last edit changed, and by how much they grew. */
  private leaves = new Int32Array(16)
  private growth = new Int32Array(16)
  readonly damage: Damage = {
    container: NONE,
    first: 0,
    end: 0,
    isSameShape: false,
    hasMoved: false
  }

  constructor(
    public text: T,
    readonly strings: Names,
    captureComments = false
  ) {
    if (captureComments) {
      this.comments = new CommentRanges()
      this.pending = new CommentRanges()
    }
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

  node(entry: number): number {
    return this.hasOwners ? this.entries.node[entry]! : NONE
  }

  setNode(entry: number, node: number): void {
    if (!this.hasOwners) {
      this.hasOwners = true
      this.entries.addOwners()
      this.fresh.addOwners()
    }
    this.entries.node[entry] = node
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

  /** Tells every owner from `first` on where its entry is now. */
  retag(tags: Int32Array, first: number): void {
    if (!this.hasOwners) return
    const { node, count } = this.entries
    for (let at = first; at < count; at++) if (node[at] !== NONE) tags[node[at]!] = at
  }

  source(entry: number): string {
    return this.text.slice(this.start(entry), this.end(entry))
  }

  /** The text of a string, or null for anything else. */
  string(entry: number): string | null {
    if (entry === NONE || this.entries.kind[entry] !== STRING) return null
    const inner = this.text.slice(this.start(entry) + 1, this.end(entry) - 1)
    return inner.includes('\\') ? unescapeString(inner) : inner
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

  /**
   * The value of the whole file. With the one from before the last edit that could be read, only what
   * changed and everything around it is new, so readers can skip what is still the same object.
   */
  snapshot(previous?: unknown): unknown {
    if (this.isBroken || !this.count) throw new SyntaxError('Incomplete JSONC')
    const { container, first } = this.damage
    if (container === NONE || previous === undefined) return this.value(0)
    const { parent } = this.entries
    const path: number[] = []
    for (let at = this.isOneValue ? first : container; parent[at] !== NONE; at = parent[at]!)
      path.push(at)
    return this.renew(previous, path, path.length)
  }

  private renew(old: unknown, path: readonly number[], level: number): unknown {
    if (!level) {
      if (this.isOneValue) return this.value(this.damage.first)
      const { container, first, end } = this.damage
      if (!Array.isArray(old)) return this.value(container)
      let index = 0
      for (let at = container + 1; at < first; at = this.after(at)) index++
      const items = old.slice(0, index)
      for (let at = first; at < end; at = this.after(at)) items.push(this.value(at))
      // Whatever follows the new ones is the same as before.
      let rest = 0
      for (let at = end; at < this.after(container); at = this.after(at)) rest++
      for (let at = old.length - rest; at < old.length; at++) items.push(old[at])
      return items
    }
    const member = path[level - 1]!
    if (Array.isArray(old)) {
      const items = old.slice()
      const index = this.indexOf(member)
      items[index] = this.renew(old[index], path, level - 1)
      return items
    }
    // Another member with the same name comes later, so this one cannot be seen.
    if (this.child(this.parent(member), this.key(member)) !== member) return old
    const name = this.keyText(member)
    const members = old as Record<string, unknown>
    return { ...members, [name]: this.renew(members[name], path, level - 1) }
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
    if (!this.count || (pointer && pointer[0] !== '/') || /~(?![01])/.test(pointer)) return NONE
    let entry = 0
    for (const segment of pointer.split('/').slice(1)) {
      const name = segment.includes('~')
        ? segment.replaceAll('~1', '/').replaceAll('~0', '~')
        : segment
      if (this.kind(entry) === ARRAY) {
        let index = Number(name)
        const end = this.after(entry)
        let at = entry + 1
        while (at < end && index-- > 0) at = this.after(at)
        if (at >= end || !/^\d+$/.test(name)) return NONE
        entry = at
      } else entry = this.named(entry, name)
      if (entry === NONE) return NONE
    }
    return entry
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
    this.lostCount = 0
    const delta = text.length - this.text.length
    this.text = text
    if (!changes.length) return !this.isBroken
    if (this.comments?.count && this.isBroken) return this.readAll()
    if (!this.isBroken && this.count && this.updateLeaves(changes)) return true
    let { from } = changes[0]!
    let { to } = changes[changes.length - 1]!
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
          return true
        }
        // Its brackets do not match any more, so whatever is around it has to be read.
        first = Math.min(first, this.start(container))
        last = Math.max(last, this.end(container))
        container = this.parent(container)
      }
    }
    if (this.readAll()) return true
    this.shift(from, to, delta)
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
      reader.open(this.text, begin)
      const isString = kind[at] === STRING
      const stop = isString ? this.readString(begin) : this.readLiteral(begin)
      if (stop !== begin + length[at]! + added) return false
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
      if (grown) this.comments?.growAfter(start[leaf]! + length[leaf]!, grown)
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
    this.isOneValue = from === to
    damage.isSameShape = true
    damage.hasMoved = false
    return true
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
    while (next < end && this.memberStart(next) < to) next += size[next]!
    const close = start[container]! + length[container]! - 1 + delta
    const isObject = entries.kind[container] === OBJECT
    const isResync = (at: number) => {
      while (next < end && this.memberStart(next) + delta < at) next += size[next]!
      return next < end && this.memberStart(next) + delta === at
    }
    fresh.count = 0
    if (this.pending) this.pending.count = 0
    this.owner = NONE
    reader.open(this.text, position)
    const stop = this.readBody(isObject, position, isFirst, 0, isResync)
    if (stop < 0 || (this.stoppedAtClose && stop !== close + 1)) return false
    if (this.stoppedAtClose) next = end
    if (this.comments)
      this.commentsChanged = this.comments.splice(position, stop - delta, delta, this.pending!)
    this.replace(container, first, next, delta)
    return true
  }

  /** Puts the entries that were read into their place. */
  private replace(container: number, first: number, next: number, delta: number): void {
    const { entries, fresh, damage } = this
    damage.isSameShape = this.hasSameShape(first, next)
    this.isOneValue =
      first < next &&
      fresh.count > 0 &&
      this.after(first) === next &&
      fresh.size[0] === fresh.count &&
      entries.key[first] === fresh.key[0]
    if (this.hasOwners) {
      this.adopt(first, next, 0, fresh.count)
      for (let at = first; at < next; at++) this.lose(entries.node[at]!)
    }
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
    damage.hasMoved = !damage.isSameShape || this.lostCount > 0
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
   * Gives new entries what belonged to the old ones they stand for: a member with the same name, a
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
    if (fresh.node[freshAt] !== NONE) return
    fresh.node[freshAt] = entries.node[at]!
    entries.node[at] = NONE
    if (entries.kind[at] === fresh.kind[freshAt])
      this.adopt(at + 1, at + entries.size[at]!, freshAt + 1, freshAt + fresh.size[freshAt]!)
  }

  private lose(node: number): void {
    if (node === NONE) return
    if (this.lostCount === this.lost.length) {
      const lost = new Int32Array(this.lostCount * 2)
      lost.set(this.lost)
      this.lost = lost
    }
    this.lost[this.lostCount++] = node
  }

  /** Reads the whole text. */
  private readAll(): boolean {
    const { fresh, reader, entries } = this
    fresh.count = 0
    if (this.pending) this.pending.count = 0
    this.owner = NONE
    reader.open(this.text, 0, this.text.length)
    let position = this.skip(0)
    if (position >= 0) position = this.readValue(position, 0, NONE, 0)
    if (position >= 0) position = this.skip(position)
    if (position !== this.text.length) {
      this.problem = position < 0 ? ~position : position
      return false
    }
    if (this.hasOwners) {
      this.adopt(0, entries.count, 0, fresh.count)
      for (let at = 0; at < entries.count; at++) this.lose(entries.node[at]!)
    }
    if (this.comments) {
      this.commentsChanged = !!(this.comments.count || this.pending!.count)
      this.comments.take(this.pending!)
    }
    this.fresh = entries
    this.entries = fresh
    this.brokenFrom = this.brokenTo = NONE
    this.damage.container = NONE
    this.damage.first = 0
    this.damage.end = this.entries.count
    this.damage.isSameShape = false
    this.damage.hasMoved = true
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
    const { reader } = this
    for (;;) {
      let code = reader.at(position)
      if (isSpace(code)) code = reader.at((position = reader.pastSpace(position)))
      if (code !== 47) return position
      const start = position
      let tag = 0
      code = reader.at(position + 1)
      if (code === 47) {
        if (this.pending && previous !== NONE) {
          let at = start
          while (
            at > previous &&
            (reader.at(at - 1) === 32 || reader.at(at - 1) === 9 || reader.at(at - 1) === 44)
          )
            at--
          if (at === previous) {
            // A disabled property gets its own row even after another member.
            at = start + 2
            while (reader.at(at) === 32 || reader.at(at) === 9) at++
            if (reader.at(at) !== 34) tag = TRAILING
          }
        }
        position += 2
        while ((code = reader.at(position)) !== 10 && code !== -1) position++
      } else if (code === 42) {
        position += 2
        while (reader.at(position) !== 42 || reader.at(position + 1) !== 47) {
          const ch = reader.at(position++)
          if (ch === -1) return ~(position - 1)
          if (ch === 10) tag = MULTILINE
        }
        position += 2
      } else return ~position
      this.pending?.push(start, position, tag)
    }
  }

  /** Reads the members of a container up to its bracket, or to one that is known already. */
  private readBody(
    isObject: boolean,
    position: number,
    isFirst: boolean,
    level: number,
    isKnown?: (at: number) => boolean
  ): number {
    const { reader } = this
    const close = isObject ? 125 : 93
    let needsComma = !isFirst
    let previous = isFirst ? NONE : position
    for (;;) {
      position = this.skip(position, previous)
      if (position < 0) return position
      const code = reader.at(position)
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
        position = this.readString(position)
        if (position < 0) return position
        const inner = reader.slice(start + 1, position - 1)
        let key = inner.includes('\\') ? NONE : this.strings.find(inner)
        // A name of its own, because a part of the text would keep all of it.
        if (key < 0) key = this.strings.id(unescapeString(inner))
        if (reader.at(position) !== 58) {
          position = this.skip(position)
          if (position < 0) return position
          if (reader.at(position) !== 58) return ~position
        }
        position = this.skip(position + 1)
        if (position < 0) return position
        position = this.readValue(position, position - start, key, level + 1)
      } else position = this.readValue(position, 0, NONE, level + 1)
      if (position < 0) return position
      previous = position
      needsComma = true
    }
  }

  private readValue(position: number, keyBack: number, key: number, level: number): number {
    const { reader, fresh } = this
    const start = position
    const code = reader.at(position)
    const { owner } = this
    let entry: number
    if (code === 123 || code === 91) {
      if (level > MOST_LEVELS) return ~position
      entry = fresh.push(code === 123 ? OBJECT : ARRAY, start, keyBack, key, owner)
      this.owner = entry
      position = this.readBody(code === 123, position + 1, true, level)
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
    // Most of them are whole numbers.
    if (code > 48 && code <= 57)
      do code = reader.at(++position)
      while (code >= 48 && code <= 57)
    const whole = position
    for (; ; code = reader.at(++position)) {
      // Letters, digits and the signs of numbers.
      if (!(
        (code >= 48 && code <= 57) ||
        (code >= 97 && code <= 122) ||
        code === 45 ||
        code === 46 ||
        code === 43 ||
        code === 69
      ))
        break
    }
    if (position === whole && position > start) return position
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
