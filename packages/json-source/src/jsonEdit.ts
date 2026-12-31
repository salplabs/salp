import type { Changes, Text } from '@salpland/pegea/document'
import { Edits, type Lines } from './edits'
import { lastPointerSegmentOf, parentPointerOf, pointerSegments } from './jsonPointer'
import { ARRAY, NONE, OBJECT, type Tape } from './tape'

/** Something that a form, a fix or a menu does to a value, told by its pointer. */
export type JsonEdit =
  | { kind: 'set'; pointer: string; value: unknown }
  | { kind: 'remove'; pointer: string }
  | { kind: 'append'; pointer: string; value: unknown }
  | { kind: 'rename'; pointer: string; key: string }

/** What an edit does to the text, or null if it doesn't fit. */
export function changesFor(tape: Tape, edit: JsonEdit): Changes | null {
  const edits = new Edits(tape)
  return write(tape, edits, edit) ? edits.finish() : null
}

/** Collects what an edit does to the text. Returns false if it doesn't fit. */
export function write<T extends Lines>(tape: Tape<T>, edits: Edits<T>, edit: JsonEdit): boolean {
  if (tape.isBroken) return false
  const entry = tape.find(edit.pointer)
  if (edit.kind === 'remove') {
    if (entry <= 0) return false
    edits.remove(entry)
  } else if (edit.kind === 'rename') {
    const key = edit.key.trim()
    const isFree = !!key && entry > 0 && tape.key(entry) >= 0
    if (!isFree || tape.named(tape.parent(entry), key) !== NONE) return false
    edits.rename(entry, key)
  } else if (edit.kind === 'append' && entry !== NONE && tape.kind(entry) === ARRAY)
    edits.append(entry, null, edit.value)
  else {
    const value = edit.kind === 'append' ? [edit.value] : edit.value
    if (entry !== NONE) edits.replace(entry, value)
    else return create(tape, edits, edit.pointer, value)
  }
  return true
}

/** Writes a value and everything on the way there, up to what the file has already. */
function create<T extends Lines>(
  tape: Tape<T>,
  edits: Edits<T>,
  pointer: string,
  value: unknown
): boolean {
  while (pointer) {
    const parent = tape.find(parentPointerOf(pointer))
    const name = lastPointerSegmentOf(pointer)
    if (parent !== NONE) {
      if (tape.kind(parent) > ARRAY) return false
      const isItem = tape.kind(parent) === ARRAY
      if (isItem && !/^\d+$/.test(name)) return false
      edits.append(parent, tape.kind(parent) === OBJECT ? name : null, value)
      return true
    }
    value = /^\d+$/.test(name) ? [value] : { [name]: value }
    pointer = parentPointerOf(pointer)
  }
  return false
}

/**
 * Collects multiple path-level edits against one `Tape` without creating intermediate strings.
 * Merges creates under the same missing ancestor and pairs removes with adds on the same object
 * so `Edits` never overlaps ranges or strands commas.
 */
export class TapeEditor<T extends Lines = Text> {
  private readonly removed = new Map<number, Set<number>>()
  private readonly addedObjects = new Map<number, Map<string, unknown>>()
  private readonly addedItems = new Map<number, unknown[]>()
  private readonly replaced = new Map<number, unknown>()

  constructor(
    readonly tape: Tape<T>,
    readonly edits: Edits<T> = new Edits(tape)
  ) {}

  replace(entry: number, value: unknown): void {
    this.replaced.set(entry, value)
  }

  rename(entry: number, key: string): void {
    this.edits.rename(entry, key)
  }

  remove(entry: number): boolean {
    if (entry <= 0) return false
    const parent = this.tape.parent(entry)
    let set = this.removed.get(parent)
    if (!set) this.removed.set(parent, (set = new Set()))
    set.add(entry)
    return true
  }

  append(container: number, key: string | null, value: unknown): boolean {
    const kind = this.tape.kind(container)
    if (key === null) {
      if (kind !== ARRAY) return false
      let items = this.addedItems.get(container)
      if (!items) this.addedItems.set(container, (items = []))
      items.push(value)
      return true
    }
    if (kind !== OBJECT) return false
    let members = this.addedObjects.get(container)
    if (!members) this.addedObjects.set(container, (members = new Map()))
    members.set(key, value)
    return true
  }

  /** Sets a value at `segments`, creating missing intermediate containers, or removes when `undefined`. */
  setPath(segments: readonly (string | number)[], value: unknown): boolean {
    const { tape } = this
    if (tape.isBroken || !tape.count) return false
    if (!segments.length) {
      if (value === undefined) return false
      this.replace(0, value)
      return true
    }
    let entry = 0
    let depth = 0
    while (depth < segments.length) {
      const segment = segments[depth]!
      const kind = tape.kind(entry)
      let child = NONE
      if (kind === OBJECT) child = tape.named(entry, String(segment))
      else if (kind === ARRAY) {
        const index =
          typeof segment === 'number'
            ? segment
            : /^\d+$/.test(segment)
              ? Number(segment)
              : -1
        if (index >= 0) {
          let at = entry + 1
          const end = tape.after(entry)
          for (let i = 0; at < end && i < index; i++) at = tape.after(at)
          if (at < end) child = at
        }
      } else return false
      if (child === NONE) break
      entry = child
      depth++
    }
    if (depth < segments.length && this.replaced.has(entry)) {
      return mergeInto(this.replaced.get(entry), segments, depth, value)
    }
    if (depth === segments.length) {
      if (value === undefined) return this.remove(entry)
      this.replace(entry, value)
      return true
    }
    if (value === undefined) return true
    const parentKind = tape.kind(entry)
    if (parentKind > ARRAY) return false
    const first = segments[depth]!
    if (parentKind === ARRAY) {
      if (typeof first !== 'number' && !/^\d+$/.test(first)) return false
      const nested = buildNested(segments, depth + 1, value)
      return this.append(entry, null, nested)
    }
    const key = String(first)
    let members = this.addedObjects.get(entry)
    if (!members) this.addedObjects.set(entry, (members = new Map()))
    if (depth === segments.length - 1) {
      members.set(key, value)
      return true
    }
    const existing = members.get(key)
    if (existing !== undefined) {
      if (!mergeInto(existing, segments, depth + 1, value)) return false
      return true
    }
    members.set(key, buildNested(segments, depth + 1, value))
    return true
  }

  /** Sets a value by JSON pointer string. */
  setPointer(pointer: string, value: unknown): boolean {
    return this.setPath(pointer ? pointerSegments(pointer) : [], value)
  }

  /** Appends an item to an array at `segments`, creating the array if absent. */
  appendAtPath(segments: readonly (string | number)[], item: unknown): boolean {
    const { tape } = this
    if (tape.isBroken || !tape.count) return false
    const target = this.findPath(segments)
    if (target === NONE) return this.setPath(segments, [item])
    return this.append(target, null, item)
  }

  /** Finds an entry by path segments, or {@link NONE}. */
  findPath(segments: readonly (string | number)[]): number {
    const { tape } = this
    if (tape.isBroken || !tape.count) return NONE
    let entry = 0
    for (let depth = 0; depth < segments.length; depth++) {
      const segment = segments[depth]!
      const kind = tape.kind(entry)
      if (kind === OBJECT) entry = tape.named(entry, String(segment))
      else if (kind === ARRAY) {
        const index =
          typeof segment === 'number'
            ? segment
            : /^\d+$/.test(segment)
              ? Number(segment)
              : -1
        if (index < 0) return NONE
        let at = entry + 1
        const end = tape.after(entry)
        for (let i = 0; at < end && i < index; i++) at = tape.after(at)
        entry = at < end ? at : NONE
      } else return NONE
      if (entry === NONE) return NONE
    }
    return entry
  }

  /** Commits collected changes into `this.edits`. */
  flush(): void {
    const { tape, edits } = this
    for (const [entry, value] of this.replaced) {
      if (this.isRemoved(entry) || this.hasReplacedAncestor(entry)) continue
      edits.replace(entry, value)
    }
    for (const [container, added] of this.addedObjects) {
      if (this.isRemoved(container) || this.replaced.has(container) || this.hasReplacedAncestor(container))
        continue
      const removedSet = this.removed.get(container)
      const pairs = [...added]
      if (removedSet?.size) {
        const removed = [...removedSet].sort((a, b) => a - b)
        removedSet.clear()
        // Reuse vacated slots so removeAll and appendAll never collide on one container.
        while (removed.length && pairs.length) {
          const old = removed.pop()!
          const [key, value] = pairs.pop()!
          edits.rename(old, key)
          edits.replace(old, value)
        }
        if (removed.length) edits.removeAll(container, removed)
      }
      if (pairs.length) edits.appendAll(container, pairs)
    }
    this.addedObjects.clear()
    for (const [container, items] of this.addedItems) {
      if (this.isRemoved(container) || this.replaced.has(container) || this.hasReplacedAncestor(container))
        continue
      edits.appendAll(
        container,
        items.map(value => [null, value] as const)
      )
    }
    this.addedItems.clear()
    for (const [container, removedSet] of this.removed) {
      if (
        !removedSet.size ||
        this.isRemoved(container) ||
        this.replaced.has(container) ||
        this.hasReplacedAncestor(container)
      )
        continue
      edits.removeAll(
        container,
        [...removedSet].sort((a, b) => a - b)
      )
    }
    this.removed.clear()
    this.replaced.clear()
  }

  finish(this: TapeEditor<Text>): Changes {
    this.flush()
    return this.edits.finish()
  }

  private hasReplacedAncestor(entry: number): boolean {
    const { tape } = this
    for (let at = tape.parent(entry); at !== NONE; at = tape.parent(at))
      if (this.replaced.has(at)) return true
    return false
  }

  private isRemoved(entry: number): boolean {
    const { tape } = this
    for (let at = entry; at > 0; at = tape.parent(at))
      if (this.removed.get(tape.parent(at))?.has(at)) return true
    return false
  }
}

function buildNested(
  segments: readonly (string | number)[],
  from: number,
  value: unknown
): unknown {
  let result = value
  for (let i = segments.length - 1; i >= from; i--) {
    const name = segments[i]!
    result = typeof name === 'number' ? [result] : { [String(name)]: result }
  }
  return result
}

function mergeInto(
  target: unknown,
  segments: readonly (string | number)[],
  from: number,
  value: unknown
): boolean {
  let current = target
  for (let i = from; i < segments.length - 1; i++) {
    const seg = segments[i]!
    if (!current || typeof current !== 'object' || Array.isArray(current)) return false
    const record = current as Record<string, unknown>
    const key = String(seg)
    if (!Object.hasOwn(record, key)) record[key] = typeof segments[i + 1] === 'number' ? [] : {}
    current = record[key]
  }
  if (!current || typeof current !== 'object') return false
  const last = segments[segments.length - 1]!
  if (Array.isArray(current)) {
    if (typeof last !== 'number' && !/^\d+$/.test(last)) return false
    current[Number(last)] = value
    return true
  }
  ;(current as Record<string, unknown>)[String(last)] = value
  return true
}
