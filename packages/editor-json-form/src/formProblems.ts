import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { NONE, type JsonEdit } from '@salplabs/json-source/tape'
import type { FormEntries } from './formEntries'
import type { FormIssue } from './formValidation'

const byEntry = (a: Problem, b: Problem) => a.entry - b.entry

export interface Problem {
  readonly handle: number
  entry: number
  readonly issue: FormIssue
  /** Where it was reported. */
  readonly pointer: string
}

export class FormProblems {
  constructor(private readonly values: FormEntries) {}
  problems: readonly Problem[] = []
  /** Diagnostics received while the file could not be parsed. */
  private pendingIssues?: ReadonlyMap<string, readonly FormIssue[]>

  /**
   * Problems stay with their values, and go with them. Returns false if they are not in the same
   * order any more.
   */
  follow(): boolean {
    if (this.pendingIssues) {
      this.replace(this.pendingIssues)
      return false
    }
    const { problems } = this
    let isSame = true
    let last = 0
    for (let at = 0; at < problems.length; at++) {
      const problem = problems[at]!
      const entry = this.values.entryOf(problem.handle)
      isSame &&= entry >= last
      last = problem.entry = entry
    }
    if (!isSame) this.problems = problems.filter(({ entry }) => entry !== NONE).sort(byEntry)
    return isSame
  }

  replace(issues: ReadonlyMap<string, readonly FormIssue[]>): void {
    const found: Problem[] = []
    this.pendingIssues = this.values.tape.isBroken || !this.values.tape.count ? issues : undefined
    // A missing setting belongs to its nearest existing ancestor.
    if (!this.pendingIssues && issues.size)
      this.values.tape.findAll(issues.keys(), (entry, _, pointer) => {
        const handle = this.values.handleOf(entry)
        for (const issue of issues.get(pointer)!) found.push({ entry, handle, issue, pointer })
      })
    this.problems = found.sort(byEntry)
  }

  /** Recheck a menu or hover action against the edits still offered for this value. */
  editFor(problem: Problem, edit: JsonEdit): JsonEdit | null {
    const { tape } = this.values
    let entry = this.values.entryOf(problem.handle)
    if (entry === NONE) return null
    let at = this.first(entry)
    for (; ; at++) {
      const current = this.problems[at]
      if (current?.entry !== entry) return null
      if (
        current.pointer === problem.pointer &&
        current.issue.fixes?.some(fix => sameEdit(fix.edit, edit))
      )
        break
    }
    const known = problem.pointer.split('/')
    const path = edit.pointer.split('/')
    let depth = 0
    for (let at = entry; at > 0; at = tape.parent(at)) depth++
    let shared = 0
    while (shared < depth && path[shared + 1] === known[shared + 1]) shared++
    for (; depth > shared; depth--) entry = tape.parent(entry)
    const pointer = [tape.pointer(entry), ...path.slice(shared + 1)].join('/')
    return { ...edit, pointer }
  }

  /** The number of the first problem at an entry or behind it. */
  first(entry: number): number {
    let low = 0
    let high = this.problems.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.problems[middle]!.entry < entry) low = middle + 1
      else high = middle
    }
    return low
  }
}

/** Whether two problems look the same in a row. */
export const isSameProblem = (a: Problem, b: Problem) =>
  a.entry === b.entry &&
  a.issue.message === b.issue.message &&
  a.issue.severity === b.issue.severity &&
  a.pointer === b.pointer &&
  a.issue.fixes?.length === b.issue.fixes?.length &&
  (!a.issue.fixes ||
    a.issue.fixes.every(({ title, edit }, i) => {
      const other = b.issue.fixes![i]!
      return title === other.title && sameEdit(edit, other.edit)
    }))

function sameEdit(a: JsonEdit, b: JsonEdit): boolean {
  if (a === b) return true
  if (a.pointer !== b.pointer || a.kind !== b.kind) return false
  if (a.kind === 'rename') return b.kind === 'rename' && a.key === b.key
  return a.kind === 'remove' || ('value' in b && jsonEquals(a.value, b.value))
}
