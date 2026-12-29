import { ARRAY, type Tape } from '@salpland/json-source/tape'
import type { FormIssue } from './formValidation'

/** A problem, and the pointer that it was reported for. */
export interface FoundIssue {
  readonly issue: FormIssue
  readonly pointer: string
}

/** Problems by the names that lead to them. */
interface Place {
  readonly issues: FoundIssue[]
  readonly members: Map<string, Place>
}

type Found = (entry: number, found: FoundIssue) => void

const place = (): Place => ({ issues: [], members: new Map() })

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
    for (const segment of pointer.split('/').slice(1)) {
      const name = segment.replaceAll('~1', '/').replaceAll('~0', '~')
      let inner = at.members.get(name)
      if (!inner) at.members.set(name, (inner = place()))
      at = inner
    }
    for (const issue of own) at.issues.push({ issue, pointer })
  }
  visit(tape, root, 0, found)
}

function visit(tape: Tape, { issues, members }: Place, entry: number, found: Found): void {
  for (const issue of issues) found(entry, issue)
  if (!members.size) return
  const known = new Map<string, number>()
  if (tape.kind(entry) <= ARRAY) {
    const end = tape.after(entry)
    let index = 0
    for (let at = entry + 1; at < end; at = tape.after(at), index++) {
      const name = tape.key(at) < 0 ? String(index) : tape.keyText(at)
      if (members.has(name)) known.set(name, at)
    }
  }
  for (const [name, inner] of members) {
    const at = known.get(name)
    if (at === undefined) visitMissing(inner, entry, found)
    else visit(tape, inner, at, found)
  }
}

function visitMissing({ issues, members }: Place, entry: number, found: Found): void {
  for (const issue of issues) found(entry, issue)
  for (const inner of members.values()) visitMissing(inner, entry, found)
}
