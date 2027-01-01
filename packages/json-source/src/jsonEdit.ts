import type { Changes } from '@salplabs/pegea/document'
import { Edits, type Lines } from './edits'
import { pointerSegments } from './jsonPointer'
import { arrayIndex, isMemberPointer, missingBranch } from './pointerPath'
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
export function write<T extends Lines>(
  tape: Tape<T>,
  edits: Edits<T>,
  edit: JsonEdit,
  path?: readonly (string | number)[]
): boolean {
  if (tape.isBroken) return false
  let entry = NONE
  let parent = NONE
  tape.findAll([edit.pointer], (at, found) => {
    if (found) entry = at
    else parent = at
  })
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
    else {
      if (!isMemberPointer(edit.pointer) || parent === NONE || tape.kind(parent) > ARRAY)
        return false
      const names = path ?? pointerSegments(edit.pointer)
      let depth = 0
      for (let at = parent; at > 0; at = tape.parent(at)) depth++
      const name = String(names[depth])
      if (tape.kind(parent) === ARRAY) {
        // In a path, "0" is the name of a member.
        if (path && typeof path[depth] !== 'number') return false
        if (arrayIndex(name) !== tape.childCount(parent)) return false
      }
      const branch = missingBranch(names, depth, value, !!path)
      if (branch === undefined) return false
      edits.append(parent, tape.kind(parent) === OBJECT ? name : null, branch)
    }
  }
  return true
}
