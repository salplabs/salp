import type { BuildChange } from './contracts'
import type { SessionChange } from '@salplabs/protocol'

/** Capture visible binary views once as the shared JSON-safe request data. */
export function captureSessionChanges(changes: BuildChange[]): SessionChange[] {
  return changes.map(change =>
    typeof change === 'string'
      ? change
      : {
          ...change,
          bytes: change.bytes === undefined ? undefined : Array.from(change.bytes)
        }
  )
}
