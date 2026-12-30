import type { Text } from './text'
import { breaksBefore, leafStart, linesBefore, type Leaf } from './tree'

/** The start of a file says enough about how it is indented. */
export const INDENT_SAMPLE = 1 << 15
const WIDEST_STEP = 8
const LONGEST_INDENT = 256

/**
 * Columns per level the way a text is written: the most common change in leading spaces from one
 * line to the next, or the tab size with tabs. Returns 0 if nothing is indented yet.
 */
export function indentStep(text: Text, tabSize: number): number {
  const sample = text.slice(0, Math.min(text.length, INDENT_SAMPLE))
  const steps = new Int32Array(WIDEST_STEP + 1)
  let tabbed = 0
  let spaced = 0
  let before = 0
  for (let at = 0; at < sample.length;) {
    const start = at
    while (sample.charCodeAt(at) === 32) at++
    const first = sample.charCodeAt(at)
    const spaces = at - start
    if (first === 9) tabbed++
    else if (first !== 10 && at < sample.length) {
      if (spaces) spaced++
      // One column is alignment, as in block comments.
      const step = Math.abs(spaces - before)
      if (step > 1 && step <= WIDEST_STEP) steps[step]!++
      before = spaces
    }
    at = sample.indexOf('\n', at) + 1
    if (!at) break
  }
  if (tabbed >= spaced) return tabbed && tabSize
  let best = 0
  for (let step = 2; step <= WIDEST_STEP; step++) if (steps[step]! > steps[best]!) best = step
  return best
}

/** Read only the leading part even when a line is several megabytes long. */
export function linePrefix(
  text: Text,
  line: number,
  limit = LONGEST_INDENT,
  from = text.lineStart(line)
): string {
  return text.slice(from, Math.min(text.lineEnd(line), from + limit))
}

/** Lines that belong to another one are not looked for beyond this. */
const FARTHEST = 10_000

/**
 * Reads how lines start. All lines in the same leaf are looked up in the tree at once, so going from
 * one to the next takes no longer than reading its characters.
 */
export class LineReader {
  private leaf: Leaf | undefined
  /** The lines that are whole in the leaf. Each is behind the newline at `line + shift`. */
  private first = 0
  private last = -1
  private shift = 0
  /** Where the line that was read says something. */
  private source = ''
  private at = 0

  constructor(private readonly text: Text) {}

  /** Characters in front of the first one that is not a space, or -1 without any. */
  indentOf(line: number): number {
    const { text } = this
    if (line < 0 || line >= text.lines || !text.length) return -1
    if (line < this.first || line > this.last) {
      const leaf = (this.leaf = text.leafOf(line))
      this.first = leafStart && linesBefore + 1
      this.last = linesBefore + leaf.breaks - 1
      this.shift = breaksBefore(leaf.chunk, leaf.from) - linesBefore - 1
    }
    let start = 0
    if (line > this.last) this.source = linePrefix(text, line)
    else {
      const { chunk, from } = this.leaf!
      this.source = chunk.text
      start = (chunk.breaks[line + this.shift] ?? from - 1) + 1
    }
    const { source } = this
    const end = Math.min(source.length, start + LONGEST_INDENT)
    for (let at = (this.at = start); at < end; this.at = ++at) {
      const code = source.charCodeAt(at)
      if (code === 10) break
      if (code > 32 && (code < 128 || /\S/.test(source[at]!))) return at - start
    }
    return -1
  }

  startsWith(line: number, marker: string): boolean {
    return this.indentOf(line) >= 0 && this.source.startsWith(marker, this.at)
  }

  /** The closest line above that is indented less, or -1. */
  around(line: number, mostLines = FARTHEST): number {
    const indent = this.indentOf(line)
    // Nothing is around a line without indentation, so there is no need to read those above it.
    const end = indent > 0 ? Math.max(0, line - mostLines) : line
    while (--line >= end) {
      const outer = this.indentOf(line)
      if (outer >= 0 && outer < indent) return line
    }
    return -1
  }

  /** How many lines below a line are indented more. */
  below(line: number, mostLines = FARTHEST): number {
    const indent = this.indentOf(line)
    let last = line
    const end = indent < 0 ? 0 : Math.min(this.text.lines, line + mostLines)
    for (let next = line + 1; next < end; next++) {
      const inner = this.indentOf(next)
      if (inner < 0) continue
      if (inner <= indent) break
      last = next
    }
    return last - line
  }

  /** How many comments follow the one in a line, if that is the first of them. */
  commentsBelow(line: number, marker: string): number {
    let next = line
    if (!this.startsWith(line - 1, marker))
      while (next - line < FARTHEST && this.startsWith(next, marker)) next++
    return Math.max(0, next - line - 1)
  }
}
