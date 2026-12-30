import { forEachPiece, type Change, type Text } from '@salpland/pegea/document'
import { grown } from '@salpland/columns'
import { ARRAY, NONE, STRING, type Tape } from '@salpland/json-source/tape'
import type { FormDocument } from './formDocument'

/** Longer texts are compared with the whole file at once, because every piece would overlap. */
const LONGEST_PIECEWISE = 1024

export const literalPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Goes through a file in pieces, without a copy of it, to look for a text. A match belongs to the
 * piece it starts in, so `scan` leaves out those that start at `before` or behind it.
 */
export function scanText(
  text: Text,
  needle: string,
  scan: (piece: string, offset: number, before: number) => void
): void {
  const { length } = needle
  if (length > LONGEST_PIECEWISE) return scan(text.toString(), 0, text.length)
  const rest = needle.slice(1).toLowerCase()
  forEachPiece(text, (piece, offset) => {
    // The first character of this piece must be behind the first one of a match that crosses into
    // it. Most boundaries after bulk edits fail this test.
    if (
      offset &&
      length > 1 &&
      (piece.charCodeAt(0) > 127 || rest.includes(piece[0]!.toLowerCase()))
    ) {
      const from = Math.max(0, offset - length + 1)
      scan(text.slice(from, Math.min(text.length, offset + length - 1)), from, offset)
    }
    scan(piece, offset, text.length)
  })
}

/** The first entry from another one on that is not over at a position. Groups are where they start. */
export function entryBehind(tape: Tape, entry: number, position: number): number {
  const { count } = tape
  while (entry < count)
    if (tape.end(entry) <= position) entry = tape.after(entry)
    else if (tape.kind(entry) <= ARRAY && tape.start(entry) <= position) entry++
    else break
  return entry
}

/**
 * The string values of a whole file that have a text in them, whether they have a row or not. They
 * are only numbers, and belong to the version of the file in which they were found.
 */
export class StringMatches {
  /** How many values there are, and how often the text is in all of them. */
  count = 0
  occurrences = 0
  private entries = new Int32Array(16)
  /** Where the text is in the file, and the first such place of each value. */
  private places = new Int32Array(16)
  private firsts = new Int32Array(16)
  private placeCount = 0
  private readonly version: number

  constructor(
    private readonly form: FormDocument,
    private readonly find: string
  ) {
    const { tape, document } = form
    const { text } = tape
    this.version = document.version
    if (!find || !form.canEdit || text !== document.text) return
    // Only an escaped string can have one of these. Any other has to be decoded to be sure, too.
    const isEscaped = JSON.stringify(find).length !== find.length + 2
    let entry = 0
    let next = 0
    scanText(text, isEscaped ? '\\' : find, (piece, offset, before) => {
      let from = Math.max(0, next - offset)
      let hit = isEscaped ? NONE : piece.indexOf(find, from)
      let slash = piece.indexOf('\\', from)
      for (;;) {
        const isPlain = hit >= 0 && (slash < 0 || hit < slash)
        const at = offset + (isPlain ? hit : slash)
        if (at < offset || at >= before) return
        const last = isPlain ? at + find.length - 1 : at
        entry = entryBehind(tape, entry, last)
        if (entry === tape.count) next = text.length
        else if (tape.kind(entry) !== STRING || tape.start(entry) > last)
          next = Math.max(last + 1, tape.start(entry))
        else if (isPlain) {
          this.add(entry)
          if (this.placeCount === this.places.length)
            this.places = grown(this.places, this.placeCount * 2)
          this.places[this.placeCount++] = at
          this.occurrences++
          next = last + 1
        } else {
          this.addDecoded(entry)
          next = tape.end(entry)
        }
        // One of them can be far away, so it is looked for again only once it is passed.
        from = next - offset
        if (hit >= 0 && hit < from) hit = piece.indexOf(find, from)
        if (slash >= 0 && slash < from) slash = piece.indexOf('\\', from)
      }
    })
  }

  private add(entry: number): void {
    const { count } = this
    if (count && this.entries[count - 1] === entry) return
    if (count === this.entries.length) {
      this.entries = grown(this.entries, count * 2)
      this.firsts = grown(this.firsts, count * 2)
    }
    this.entries[count] = entry
    this.firsts[count] = this.placeCount
    this.count++
  }

  /** Something in the file stands for another character, so the text has no places in there. */
  private addDecoded(entry: number): void {
    if (this.count && this.entries[this.count - 1] === entry) {
      const first = this.firsts[--this.count]!
      this.occurrences -= this.placeCount - first
      this.placeCount = first
    }
    const { find } = this
    const value = this.form.tape.string(entry)!
    let at = value.indexOf(find)
    if (at < 0) return
    this.add(entry)
    for (; at >= 0; at = value.indexOf(find, at + find.length)) this.occurrences++
  }

  /** The file has changed since, so there is nothing to say about it or to replace any more. */
  get isStale(): boolean {
    const { document } = this.form
    return this.version !== document.version
  }

  at(index: number): { readonly pointer: string; readonly value: string } | undefined {
    if (index >= this.count || this.isStale) return
    const { tape } = this.form
    const entry = this.entries[index]!
    return { pointer: tape.pointer(entry), value: tape.string(entry)! }
  }

  /** Writes one of the values, or all of them in one step, and nothing else. */
  replace(replacement: string, index?: number): boolean {
    const { form, find } = this
    if (this.isStale || !form.canEdit || find === replacement) return false
    return form.apply(
      this.changes(replacement, index ?? 0, index === undefined ? this.count : index + 1)
    )
  }

  private changes(replacement: string, first: number, end: number): Change[] {
    const { tape } = this.form
    const { text } = tape
    // All of them share it, however many there are.
    const insert = text.create(JSON.stringify(replacement).slice(1, -1))
    const changes: Change[] = []
    for (let index = first; index < Math.min(end, this.count); index++) {
      let place = this.firsts[index]!
      const last = index + 1 < this.count ? this.firsts[index + 1]! : this.placeCount
      if (place === last) {
        const entry = this.entries[index]!
        const value = replaceText(tape.string(entry)!, this.find, replacement)
        changes.push({
          from: tape.start(entry),
          to: tape.end(entry),
          insert: text.create(JSON.stringify(value))
        })
      }
      for (; place < last; place++) {
        const from = this.places[place]!
        changes.push({ from, to: from + this.find.length, insert })
      }
    }
    return changes
  }
}

/** Replaces a text everywhere. Nothing in the new one is special, such as `$&`. */
export const replaceText = (value: string, find: string, replacement: string) =>
  value.replaceAll(find, () => replacement)
