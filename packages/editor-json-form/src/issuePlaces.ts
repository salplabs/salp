import { ARRAY, NONE, type Tape } from '@salpland/json-source/tape'
import type { FormIssue } from './formValidation'

/** A problem, and the pointer that it was reported for. */
export interface FoundIssue {
  readonly issue: FormIssue
  readonly pointer: string
}

/** Problems by the names that lead to them. */
interface Place {
  entry: number
  issues?: FoundIssue[]
  members?: Map<string, Place>
}

type Found = (entry: number, found: FoundIssue) => void

const place = (): Place => ({ entry: NONE })

/**
 * Finds the values that JSON pointers lead to, with a single look at each group around them.
 * Something that is missing is a problem of whatever should have it.
 */
export function findIssues(
  tape: Tape,
  issues: ReadonlyMap<string, readonly FormIssue[]>,
  found: Found
): void {
  const root = place()
  for (const [pointer, own] of issues) {
    let at = root
    for (let start = 1; start <= pointer.length;) {
      const slash = pointer.indexOf('/', start)
      const end = slash < 0 ? pointer.length : slash
      const segment = pointer.slice(start, end)
      start = end + 1
      const name = segment.includes('~')
        ? segment.replaceAll('~1', '/').replaceAll('~0', '~')
        : segment
      const members = (at.members ??= new Map<string, Place>())
      let inner = members.get(name)
      if (!inner) members.set(name, (inner = place()))
      at = inner
    }
    for (const issue of own) (at.issues ??= []).push({ issue, pointer })
  }
  visit(tape, root, 0, found)
}

function visit(tape: Tape, { issues, members }: Place, entry: number, found: Found): void {
  if (issues) for (const issue of issues) found(entry, issue)
  if (!members) return
  if (tape.kind(entry) <= ARRAY) {
    const end = tape.after(entry)
    let index = 0
    for (let at = entry + 1; at < end; at = tape.after(at), index++) {
      const name = tape.key(at) < 0 ? String(index) : tape.keyText(at)
      const child = members.get(name)
      if (child) child.entry = at
    }
  }
  for (const inner of members.values()) {
    const at = inner.entry
    if (at === NONE) visitMissing(inner, entry, found)
    else visit(tape, inner, at, found)
  }
}

function visitMissing({ issues, members }: Place, entry: number, found: Found): void {
  if (issues) for (const issue of issues) found(entry, issue)
  if (members) for (const inner of members.values()) visitMissing(inner, entry, found)
}
