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
 * so `Edits` never overlaps ranges or strands commas. Everything is placed by the text before the
 * first edit, so edits of one batch must not remove or replace what another one of them writes.
 */
export class TapeEditor<T extends Lines = Text> {
  private removed: Map<number, Set<number>> | undefined
  private addedObjects: Map<number, Map<string, unknown>> | undefined
  private addedItems: Map<number, unknown[]> | undefined
  private replaced: Map<number, unknown> | undefined

  constructor(
    readonly tape: Tape<T>,
    readonly edits: Edits<T> = new Edits(tape)
  ) {}

  replace(entry: number, value: unknown): void {
    ;(this.replaced ??= new Map()).set(entry, value)
  }

  rename(entry: number, key: string): void {
    this.edits.rename(entry, key)
  }

  remove(entry: number): boolean {
    if (entry <= 0) return false
    const parent = this.tape.parent(entry)
    const map = (this.removed ??= new Map())
    let set = map.get(parent)
    if (!set) map.set(parent, (set = new Set()))
    set.add(entry)
    return true
  }

  append(container: number, key: string | null, value: unknown): boolean {
    const kind = this.tape.kind(container)
    if (key === null) {
      if (kind !== ARRAY) return false
      const map = (this.addedItems ??= new Map())
      let items = map.get(container)
      if (!items) map.set(container, (items = []))
      items.push(value)
      return true
    }
    if (kind !== OBJECT) return false
    const map = (this.addedObjects ??= new Map())
    let members = map.get(container)
    if (!members) map.set(container, (members = new Map()))
    members.set(key, value)
    return true
  }

  private walk(segments: readonly (string | number)[]): { entry: number; depth: number } | null {
    const { tape } = this
    if (tape.isBroken || !tape.count) return null
    let entry = 0
    let depth = 0
    while (depth < segments.length) {
      const segment = segments[depth]!
      const kind = tape.kind(entry)
      let child = NONE
      if (kind === OBJECT) child = tape.named(entry, String(segment))
      else if (kind === ARRAY) {
        const index =
          typeof segment === 'number' ? segment : /^\d+$/.test(segment) ? Number(segment) : -1
        if (index >= 0) {
          let at = entry + 1
          const end = tape.after(entry)
          for (let i = 0; at < end && i < index; i++) at = tape.after(at)
          if (at < end) child = at
        }
      } else return null
      if (child === NONE) break
      entry = child
      depth++
    }
    return { entry, depth }
  }

  /** Sets a value at `segments`, creating missing intermediate containers, or removes when `undefined`. */
  setPath(segments: readonly (string | number)[], value: unknown): boolean {
    if (!segments.length) {
      if (value === undefined || this.tape.isBroken || !this.tape.count) return false
      this.replace(0, value)
      return true
    }
    const found = this.walk(segments)
    if (!found) return false
    const { entry, depth } = found
    if (depth < segments.length && this.replaced?.has(entry)) {
      const next = merged(this.replaced.get(entry), segments, depth, value)
      if (next === UNFIT) return false
      this.replaced.set(entry, next)
      return true
    }
    if (depth === segments.length) {
      if (value === undefined) return this.remove(entry)
      this.replace(entry, value)
      return true
    }
    if (value === undefined) return true
    const parentKind = this.tape.kind(entry)
    if (parentKind > ARRAY) return false
    const first = segments[depth]!
    if (parentKind === ARRAY) {
      if (typeof first !== 'number' && !/^\d+$/.test(first)) return false
      return this.append(entry, null, buildNested(segments, depth + 1, value))
    }
    const key = String(first)
    const map = (this.addedObjects ??= new Map())
    let members = map.get(entry)
    if (!members) map.set(entry, (members = new Map()))
    const next = merged(members.get(key), segments, depth + 1, value)
    if (next === UNFIT) return false
    members.set(key, next)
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
    const found = this.walk(segments)
    return found && found.depth === segments.length ? found.entry : NONE
  }

  /** Commits collected changes into `this.edits`. */
  flush(): void {
    const { edits, replaced, addedObjects, addedItems, removed } = this
    if (replaced) {
      for (const [entry, value] of replaced) {
        if (this.isRemoved(entry) || this.hasReplacedAncestor(entry)) continue
        edits.replace(entry, value)
      }
    }
    if (addedObjects) {
      for (const [container, added] of addedObjects) {
        if (
          this.isRemoved(container) ||
          replaced?.has(container) ||
          this.hasReplacedAncestor(container)
        )
          continue
        const removedSet = removed?.get(container)
        const pairs = [...added]
        if (removedSet?.size) {
          const indices = [...removedSet].sort((a, b) => a - b)
          removedSet.clear()
          // Reuse vacated slots so removeAll and appendAll never collide on one container.
          while (indices.length && pairs.length) {
            const old = indices.pop()!
            const [key, value] = pairs.pop()!
            edits.rename(old, key)
            edits.replace(old, value)
          }
          if (indices.length) edits.removeAll(container, indices)
        }
        if (pairs.length) edits.appendAll(container, pairs)
      }
      addedObjects.clear()
    }
    if (addedItems) {
      for (const [container, items] of addedItems) {
        if (
          this.isRemoved(container) ||
          replaced?.has(container) ||
          this.hasReplacedAncestor(container)
        )
          continue
        edits.appendAll(
          container,
          items.map(value => [null, value] as const)
        )
      }
      addedItems.clear()
    }
    if (removed) {
      for (const [container, removedSet] of removed) {
        if (
          !removedSet.size ||
          this.isRemoved(container) ||
          replaced?.has(container) ||
          this.hasReplacedAncestor(container)
        )
          continue
        edits.removeAll(
          container,
          [...removedSet].sort((a, b) => a - b)
        )
      }
      removed.clear()
    }
    replaced?.clear()
  }

  finish(this: TapeEditor<Text>): Changes {
    this.flush()
    return this.edits.finish()
  }

  private hasReplacedAncestor(entry: number): boolean {
    if (!this.replaced) return false
    const { tape } = this
    for (let at = tape.parent(entry); at !== NONE; at = tape.parent(at))
      if (this.replaced.has(at)) return true
    return false
  }

  private isRemoved(entry: number): boolean {
    if (!this.removed) return false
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

const UNFIT = Symbol()

/** A copy of `target` with a new value inside, or {@link UNFIT}. The caller may share `target`. */
function merged(
  target: unknown,
  segments: readonly (string | number)[],
  from: number,
  value: unknown
): unknown {
  if (from === segments.length) return value
  if (target === undefined) return buildNested(segments, from, value)
  if (!target || typeof target !== 'object') return UNFIT
  const name = segments[from]!
  if (Array.isArray(target) && typeof name !== 'number' && !/^\d+$/.test(name)) return UNFIT
  const members = target as Record<string, unknown>
  const old = Object.hasOwn(members, name) ? members[name] : undefined
  const child = merged(old, segments, from + 1, value)
  if (child === UNFIT) return UNFIT
  if (!Array.isArray(target)) return { ...members, [name]: child }
  const items = target.slice()
  items[Number(name)] = child
  return items
}
