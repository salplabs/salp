import type { EditorDocument, Update } from '../../model/document'
import type { Change } from '../../model/changes'
import type { Text } from '../../text/text'
import { changeOf, compareLines } from './lines'
import { FIELDS, Hunks } from './sequences'

/** Where more lines than this changed, they are compared once typing pauses. */
const LARGE = 500
const PAUSE_MS = 250

export type ChangeKind = 'added' | 'modified' | 'deleted'

/** Lines of a document that differ from another version of it. */
export interface LineChange {
  readonly kind: ChangeKind
  /** Lines of the other version that are missing, and lines that are here instead. */
  readonly oldFrom: number
  readonly oldTo: number
  readonly from: number
  readonly to: number
}

/**
 * Follows how a document differs from another version. An edit only compares the lines around it
 * again, and moves all other changes.
 */
export class LineChanges {
  private hunks = new Hunks()
  private spare = new Hunks()
  private currentBase: Text | null = null
  private pause = 0
  private readonly unsubscribe: () => void
  private readonly listeners = new Set<() => void>()

  constructor(private readonly document: EditorDocument) {
    this.unsubscribe = document.subscribe(update => this.updated(update))
  }

  /** The version to compare with, or null. */
  get base(): Text | null {
    return this.currentBase
  }

  set base(base: Text | null) {
    this.currentBase = base
    this.hunks.clear()
    const { text } = this.document
    if (base && base !== text) compareLines(base, 0, base.lines, text, 0, text.lines, this.hunks)
    this.notify()
  }

  /** Calls a listener after every edit, and whenever the lines were compared again. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Only line boundaries, independent of edits within a changed line. */
  geometry = 0
  get positions() {
    return this.hunks.data
  }
  private notify(moved = true): void {
    if (moved) this.geometry++
    for (const listener of this.listeners) listener()
  }

  get length(): number {
    return this.hunks.length
  }

  at(index: number): LineChange {
    const { data } = this.hunks
    const at = index * FIELDS
    const oldFrom = data[at]!
    const oldTo = data[at + 1]!
    const from = data[at + 2]!
    const to = data[at + 3]!
    const kind = from === to ? 'deleted' : oldFrom === oldTo ? 'added' : 'modified'
    return { kind, oldFrom, oldTo, from, to }
  }

  /** Index of the first change that ends at or after a line. Deleted lines are above theirs. */
  indexFrom(line: number): number {
    const { data, length } = this.hunks
    let low = 0
    let high = length
    while (low < high) {
      const middle = (low + high) >> 1
      const from = data[middle * FIELDS + 2]!
      const to = data[middle * FIELDS + 3]!
      if (Math.max(from, to - 1) < line) low = middle + 1
      else high = middle
    }
    return low
  }

  /** Index of the change that a line belongs to, or -1. */
  indexAt(line: number): number {
    const index = this.indexFrom(line)
    if (index === this.length) return this.isAtEnd(index - 1, line) ? index - 1 : -1
    return this.hunks.data[index * FIELDS + 2]! <= line || this.isAtEnd(index, line) ? index : -1
  }

  /** Lines that were deleted at the very end belong to the last one that is left. */
  private isAtEnd(index: number, line: number): boolean {
    const { lines } = this.document.text
    return index >= 0 && line === lines - 1 && this.hunks.data[index * FIELDS + 2] === lines
  }

  /** The edit that takes a change back. */
  revert(index: number): Change | null {
    const base = this.currentBase
    if (!base || index < 0 || index >= this.length) return null
    const { oldFrom, oldTo, from, to } = this.at(index)
    return changeOf(this.document.text, base, Int32Array.of(from, to, oldFrom, oldTo), 0)
  }

  dispose(): void {
    clearTimeout(this.pause)
    this.unsubscribe()
  }

  private updated({ before, after, changes }: Update): void {
    const base = this.currentBase
    if (!base || !changes.length) return
    const { hunks: old, spare: next } = this
    const { data } = old
    next.clear()
    /** How many lines the edits added so far, and by how many lines the versions are apart. */
    let shift = 0
    let gap = 0
    let hunk = 0
    let isLarge = false
    let moved = false
    for (let index = 0; index < changes.length;) {
      let from = before.lineAt(changes[index]!.from)
      const start = old.indexFrom(from)
      next.append(old, hunk, start, shift)
      hunk = start
      if (hunk) gap = data[hunk * FIELDS - 3]! - data[hunk * FIELDS - 1]!
      // Everything that touches is compared at once.
      let to = from
      let added = 0
      if (hunk < old.length) from = Math.min(from, data[hunk * FIELDS + 2]!)
      const oldFrom = from + gap
      for (;;) {
        if (index < changes.length && before.lineAt(changes[index]!.from) <= to) {
          const { from: first, to: last, insert } = changes[index++]!
          const lastLine = before.lineAt(last)
          added += insert.lines - 1 - (lastLine - before.lineAt(first))
          to = Math.max(to, lastLine + 1)
        } else if (hunk < old.length && data[hunk * FIELDS + 2]! <= to) {
          to = Math.max(to, data[hunk * FIELDS + 3]!)
          hunk++
        } else break
      }
      if (hunk > start) gap = data[hunk * FIELDS - 3]! - data[hunk * FIELDS - 1]!
      const oldTo = to + gap
      const newFrom = from + shift
      shift += added
      const newTo = to + shift
      if (oldTo - oldFrom + newTo - newFrom > LARGE) {
        next.add(oldFrom, oldTo, newFrom, newTo)
        isLarge = true
      } else compareLines(base, oldFrom, oldTo, after, newFrom, newTo, next)
      if (added || next.length !== hunk) moved = true
      if (!moved)
        for (let k = start * FIELDS; k < hunk * FIELDS; k++)
          if (data[k] !== next.data[k]) {
            moved = true
            break
          }
    }
    next.append(old, hunk, old.length, shift)
    this.hunks = next
    this.spare = old
    if (isLarge) {
      clearTimeout(this.pause)
      this.pause = window.setTimeout(() => this.refine(), PAUSE_MS)
    }
    this.notify(moved)
  }

  /** Compares the lines of large changes, which edits only extend. */
  private refine(): void {
    const base = this.currentBase
    if (!base) return
    const { hunks: old, spare: next } = this
    const { text } = this.document
    next.clear()
    for (let index = 0; index < old.length; index++) {
      const { oldFrom, oldTo, from, to } = this.at(index)
      if (oldTo - oldFrom + to - from > LARGE)
        compareLines(base, oldFrom, oldTo, text, from, to, next)
      else next.add(oldFrom, oldTo, from, to)
    }
    this.hunks = next
    this.spare = old
    this.notify()
  }
}
