import type { BuildChange, DraftSource, TextSplice } from './contracts'
import type { SessionChange } from '@salpland/protocol'

type Entry = Exclude<SessionChange, string>
/** A change whose bytes can no longer change, and whose text is only joined when it is sent. */
export type CapturedChange = string | (Omit<Entry, 'source'> & { source?: DraftSource })
/** The one place where a draft differs from what the build worker has of it. */
export type DraftEdit = { path: string; kind: 'overlay'; edit: TextSplice }

/** Capture visible binary views once as the shared JSON-safe request data. */
export function captureSessionChanges(changes: readonly BuildChange[]): CapturedChange[] {
  return changes.map(change =>
    typeof change === 'string'
      ? change
      : {
          ...change,
          bytes: change.bytes === undefined ? undefined : Array.from(change.bytes)
        }
  )
}

/** The change as hosts read it, with the whole text. */
export function wholeChange(change: CapturedChange): SessionChange {
  return typeof change === 'string' || change.source === undefined
    ? (change as SessionChange)
    : { ...change, source: change.source.toString() }
}

/** Only what is new since `known`, which the receiver has, or the whole change. */
export function newInChange(
  change: CapturedChange,
  known: CapturedChange | undefined
): SessionChange | DraftEdit {
  if (typeof change === 'string' || change.kind !== 'overlay') return wholeChange(change)
  const { path, source } = change
  const edit =
    typeof source === 'object' && typeof known === 'object' && known.source !== undefined
      ? source.since(known.source)
      : undefined
  return edit ? { path, kind: 'overlay', edit } : wholeChange(change)
}

/** Whether a change is one of a draft, which a session that builds saved files has no use for. */
export function isDraftChange(change: BuildChange): boolean {
  const kind = typeof change === 'string' ? undefined : change.kind
  return kind === 'overlay' || kind === 'binary-overlay' || kind === 'overlay-remove'
}

/** Keeps the drafts that a session has after some changes. */
export function trackDrafts<T extends string | { path: string; kind?: Entry['kind'] }>(
  drafts: Map<string, T>,
  changes: readonly T[]
): void {
  for (const change of changes) {
    const path = typeof change === 'string' ? change : change.path
    const kind = typeof change === 'string' ? 'upsert' : (change.kind ?? 'upsert')
    if (kind === 'overlay' || kind === 'binary-overlay') drafts.set(path, change)
    else if (kind !== 'directory' && kind !== 'rescan') drafts.delete(path)
  }
}
