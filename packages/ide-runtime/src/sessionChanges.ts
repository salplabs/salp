import type { BuildChange, TextSplice } from './contracts'
import type { SessionChange } from '@salplabs/protocol'

type Entry = Exclude<SessionChange, string>
/** The one place where a draft differs from what the build worker has of it. */
export type DraftEdit = { path: string; kind: 'overlay'; edit: TextSplice }

/** Copy only the visible view. The worker can replay it after cancellation. */
export function captureSessionChanges(changes: readonly BuildChange[]): BuildChange[] {
  return changes.map(change =>
    typeof change === 'string'
      ? change
      : {
          ...change,
          bytes: change.bytes && new Uint8Array(change.bytes)
        }
  )
}

/** The change as hosts read it, with the whole text. */
export function wholeChange(change: BuildChange): SessionChange {
  return typeof change === 'string' || change.source === undefined
    ? (change as SessionChange)
    : { ...change, source: change.source.toString() }
}

/** Only what is new since `known`, which the receiver has, or the whole change. */
export function newInChange(
  change: BuildChange,
  known: BuildChange | undefined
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
