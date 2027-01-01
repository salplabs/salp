import type { DraftFileChange } from '@salplabs/protocol'
import { groupByConcept, type ConceptGroup } from '../tools/concepts'

/** The changes of one thread's draft, as the review shows them. */
type ChangeBefore =
  | { kind: 'missing' }
  | { kind: 'text'; text: string }
  | { kind: 'bytes'; bytes: Uint8Array }

export type ChangeEntry = {
  path: string
  before: ChangeBefore
  /** Null for deletions and binaries. */
  after: string | null
  afterBytes?: Uint8Array
  deleted: boolean
  binary: boolean
  /** Lines added and removed. */
  added: number
  removed: number
  /** Why the file could not be kept: the project changed the same lines. */
  conflict?: string
}

export type ChangeAction = 'created' | 'edited' | 'deleted'

export function changeAction(entry: ChangeEntry): ChangeAction {
  if (entry.deleted) return 'deleted'
  return entry.before.kind === 'missing' ? 'created' : 'edited'
}

export type VerificationState =
  | { state: 'idle' }
  | { state: 'running' }
  | { state: 'clean'; checkedFiles?: number; uncheckedFiles?: number }
  | { state: 'unchecked'; reason?: string }
  | {
      state: 'issues'
      errors: number
      warnings: number
      lines: string[]
      checkedFiles?: number
      uncheckedFiles?: number
    }
  | { state: 'failed'; message: string }

export type TurnChangeset = {
  /** The draft holding the changes. */
  id: string
  threadId: string
  entries: ChangeEntry[]
  verification: VerificationState
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function decode(bytes: Uint8Array | undefined): string | null {
  if (!bytes) return null
  try {
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

export function changeEntry(change: DraftFileChange): ChangeEntry {
  const text = change.binary ? null : decode(change.before)
  return {
    path: change.path,
    before:
      change.action === 'created'
        ? { kind: 'missing' }
        : text !== null
          ? { kind: 'text', text }
          : { kind: 'bytes', bytes: change.before ?? new Uint8Array() },
    after: change.binary ? null : decode(change.after),
    ...(change.binary && change.after ? { afterBytes: change.after } : {}),
    deleted: change.action === 'deleted',
    binary: change.binary,
    added: change.added,
    removed: change.removed
  }
}

export function reviewGroups(changeset: TurnChangeset): ConceptGroup<ChangeEntry>[] {
  return groupByConcept(changeset.entries)
}
