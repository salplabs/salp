import {
  NONE,
  OBJECT,
  type Lines,
  type TapeEditor
} from '@salpland/json-source/tape'
import { isMolangExpressionObject, preserveMolangVersions } from '@salpland/molang/json'

/** Set a value on a tape editor, creating missing parents and keeping `{ expression, version }` wrappers. */
export function setMolangPath<T extends Lines>(
  editor: TapeEditor<T>,
  pointer: string,
  value: unknown
): boolean {
  const { tape } = editor
  if (tape.isBroken || !tape.count) return false
  const entry = tape.find(pointer)
  if (entry !== NONE) {
    const previous = tape.value(entry)
    if (
      isMolangExpressionObject(previous) &&
      (typeof value === 'string' || typeof value === 'number')
    ) {
      const expr = tape.kind(entry) === OBJECT ? tape.named(entry, 'expression') : NONE
      if (expr !== NONE) {
        editor.replace(expr, String(value))
        return true
      }
    }
    editor.replace(entry, preserveMolangVersions(previous, value))
    return true
  }
  return editor.setPointer(pointer, value)
}
