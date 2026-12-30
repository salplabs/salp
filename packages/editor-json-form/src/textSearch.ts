import { forEachPiece, type Changes, type Text } from '@salpland/pegea/document'
import { grown } from '@salpland/columns'
import { ARRAY, Edits, STRING, type Tape } from '@salpland/json-source/tape'
import type { FormDocument } from './formDocument'

/** Longer texts are compared with the whole file at once, because every piece would overlap. */
const LONGEST_PIECEWISE = 1024

export const literalPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Finds a text in the pieces of a file, without a copy of the file. `visit` gets the last character
 * of what `pattern` found, which is `needle` or a part of it, and returns where to go on.
 */
export function scanText(
  text: Text,
  pattern: RegExp,
  needle: string,
  visit: (last: number) => number
): void {
  const { length } = needle
  const rest = needle.slice(1).toLowerCase()
  let next = 0
  const scan = (piece: string, offset: number, before: number) => {
    pattern.lastIndex = Math.max(0, next - offset)
    while (pattern.test(piece)) {
      const last = offset + pattern.lastIndex - 1
      if (last - length + 1 >= before) break
      next = visit(last)
      pattern.lastIndex = next - offset
    }
  }
  if (length > LONGEST_PIECEWISE) return scan(text.toString(), 0, text.length)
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
  while (
    entry < count &&
    (tape.kind(entry) <= ARRAY ? tape.start(entry) : tape.end(entry)) <= position
  )
    entry++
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
  private readonly version: number

  constructor(
    private readonly form: FormDocument,
    private readonly find: string
  ) {
    const { tape, document } = form
    this.version = document.version
    if (!find || !form.canEdit || tape.text !== document.text) return
    // Only an escaped string can have one of these. Any other has to be decoded to be sure, too.
    const isEscaped = JSON.stringify(find).length !== find.length + 2
    let entry = 0
    scanText(
      tape.text,
      new RegExp(isEscaped ? '\\\\' : `${literalPattern(find)}|\\\\`, 'g'),
      isEscaped ? '\\' : find,
      last => {
        entry = entryBehind(tape, entry, last)
        if (entry === tape.count) return tape.text.length
        const start = tape.start(entry)
        if (tape.kind(entry) !== STRING || start > last) return Math.max(last + 1, start)
        this.add(entry)
        return tape.end(entry)
      }
    )
  }

  private add(entry: number): void {
    const { find, form } = this
    const value = form.tape.string(entry)!
    let at = value.indexOf(find)
    if (at < 0) return
    for (; at >= 0; at = value.indexOf(find, at + find.length)) this.occurrences++
    if (this.count === this.entries.length) this.entries = grown(this.entries, this.count * 2)
    this.entries[this.count++] = entry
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

  private changes(replacement: string, first: number, end: number): Changes {
    const { tape } = this.form
    const edits = new Edits(tape)
    for (let at = first; at < Math.min(end, this.count); at++) {
      const entry = this.entries[at]!
      edits.replace(entry, replaceText(tape.string(entry)!, this.find, replacement))
    }
    return edits.finish()
  }
}

/** Replaces a text everywhere. Nothing in the new one is special, such as `$&`. */
export const replaceText = (value: string, find: string, replacement: string) =>
  value.replaceAll(find, () => replacement)
