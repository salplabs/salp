import { cloneJson, setAtPointer, valueAtPointer } from '@salpland/json-source'
import type { Lines, Tape } from '@salpland/json-source/tape'
import { isMolangExpressionObject, preserveMolangVersions } from '@salpland/molang/json'

/** Stands for a value that is written whole, with nothing left of the old one. */
const REPLACED = Symbol()

/** An effect while it changes: what the file says, and what it is going to say. */
export class EffectDraft {
  readonly before: unknown
  readonly after: unknown

  constructor(tape: Tape<Lines>) {
    this.before = tape.value(0)
    this.after = tape.value(0)
  }

  read(pointer: string): unknown {
    return valueAtPointer(this.after, pointer)
  }

  has(pointer: string): boolean {
    return this.read(pointer) !== undefined
  }

  unset(pointer: string): boolean {
    return setAtPointer(this.after, pointer, undefined)
  }

  /** Sets a value and what is missing on the way there. Versioned Molang keeps its version. */
  set(pointer: string, value: unknown): boolean {
    const previous = this.read(pointer)
    const next = cloneJson(preserveMolangVersions(previous, value))
    if (!setAtPointer(this.after, pointer, next)) return false
    if (!isMolangExpressionObject(previous) && valueAtPointer(this.before, pointer) !== undefined)
      setAtPointer(this.before, pointer, REPLACED)
    return true
  }
}
