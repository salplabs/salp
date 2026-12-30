import { BLOCK_SIZE } from '../text/reading'

/** A block of text, which is much faster to read from here than from a string. */
export const bytes = new Uint8Array(BLOCK_SIZE * 3)
const encoder = new TextEncoder()

/** Writes one byte per character to {@link bytes}. All that are not ASCII are the same. */
export function readBytes(text: string, from: number, to: number): number {
  const length = to - from
  if (encoder.encodeInto(text.slice(from, to), bytes).written !== length)
    for (let at = 0; at < length; at++) bytes[at] = Math.min(128, text.charCodeAt(from + at))
  return length
}
