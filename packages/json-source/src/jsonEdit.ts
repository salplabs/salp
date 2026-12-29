import type { Changes } from '@salpland/pegea/document'
import { Edits } from './edits'
import { lastPointerSegmentOf, parentPointerOf } from './jsonPointer'
import { ARRAY, NONE, OBJECT, type Tape } from './tape'

/** Something that a form, a fix or a menu does to a value, told by its pointer. */
export type JsonEdit =
  | { kind: 'set'; pointer: string; value: unknown }
  | { kind: 'remove'; pointer: string }
  | { kind: 'append'; pointer: string; value: unknown }
  | { kind: 'rename'; pointer: string; key: string }

/** What an edit does to the text, or null if it doesn't fit. */
export function changesFor(tape: Tape, edit: JsonEdit): Changes | null {
  if (tape.isBroken) return null
  const entry = tape.find(edit.pointer)
  const edits = new Edits(tape)
  if (edit.kind === 'remove') {
    if (entry <= 0) return null
    edits.remove(entry)
  } else if (edit.kind === 'rename') {
    const key = edit.key.trim()
    const isFree = !!key && entry > 0 && tape.key(entry) >= 0
    if (!isFree || tape.named(tape.parent(entry), key) !== NONE) return null
    edits.rename(entry, key)
  } else if (edit.kind === 'append' && entry !== NONE && tape.kind(entry) === ARRAY)
    edits.append(entry, null, edit.value)
  else {
    const value = edit.kind === 'append' ? [edit.value] : edit.value
    if (entry !== NONE) edits.replace(entry, value)
    else if (!create(tape, edits, edit.pointer, value)) return null
  }
  return edits.finish()
}

/** Writes a value and everything on the way there, up to what the file has already. */
function create(tape: Tape, edits: Edits, pointer: string, value: unknown): boolean {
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
