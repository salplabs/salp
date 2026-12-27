import type { ViewUpdate } from '@codemirror/view'
import type { StringPatch } from '../../editor/history'

/** Match CodeMirror Text line-break normalization without touching LF-only ropes. */
export function normalizeLineEndings(text: string): string {
  return text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n')
}

export function singleDocEdit(update: ViewUpdate): StringPatch | undefined {
  const patches: StringPatch[] = []
  update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    patches.push({
      from: fromA,
      deleted: update.startState.doc.sliceString(fromA, toA),
      inserted: inserted.toString()
    })
  })
  return patches.length === 1 ? patches[0] : undefined
}

/** Preserve unchanged prefixes/suffixes when a canonical source changes externally. */
export function documentChange(
  current: string,
  next: string
): { from: number; to: number; insert: string } {
  let prefix = 0
  const maxPrefix = Math.min(current.length, next.length)
  while (prefix < maxPrefix && current.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++
  let suffix = 0
  const maxSuffix = Math.min(current.length - prefix, next.length - prefix)
  while (
    suffix < maxSuffix &&
    current.charCodeAt(current.length - suffix - 1) === next.charCodeAt(next.length - suffix - 1)
  )
    suffix++
  return {
    from: prefix,
    to: current.length - suffix,
    insert: next.slice(prefix, next.length - suffix)
  }
}
