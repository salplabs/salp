import type { Text } from './text'

/** The start of a file says enough about how it is indented. */
export const INDENT_SAMPLE = 1 << 15
const WIDEST_STEP = 8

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
  limit = 256,
  from = text.lineStart(line)
): string {
  return text.slice(from, Math.min(text.lineEnd(line), from + limit))
}

/** Characters in front of the first one that is not a space, or -1 without any. */
export function indentOf(text: Text, line: number): number {
  return linePrefix(text, line).search(/\S/)
}
