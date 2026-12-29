import type { Language } from './language'
import { TokenRuns, runEnd, runRole } from './tokens'

/** Enough for a word on either side, without walking a multi-megabyte line. */
const MARGIN = 256

/** Color a window with context on both ends, then emit only the part on screen. */
export function withContext(paint: Language['tokenize']): Language['tokenize'] {
  let scratch: TokenRuns | undefined
  return (text, state, runs, document, part) => {
    if (!text.length || !part || !document || part.length === text.length)
      return paint(text, state, runs)
    const left = Math.min(MARGIN, part.start)
    const from = part.from - left
    const end = left + text.length
    const to = Math.min(part.from + text.length + MARGIN, part.from - part.start + part.length)
    const nearby = document.slice(from, to)
    const buffer = (scratch ??= new TokenRuns())
    buffer.reset()
    const next = paint(nearby, left ? document.stateAt(from) : state, buffer)
    for (let i = 0; i < buffer.length; i++) {
      const run = buffer.data[i]!
      const stop = runEnd(run)
      if (stop > left) runs.push(Math.min(stop, end) - left, runRole(run))
      if (stop >= end) break
    }
    return next
  }
}
