import { joinTexts } from '../app/workbench/editor/indexedRecoveryStorage'
import type {
  CapturedSnapshot,
  WorkspaceRecoverySnapshot
} from '../app/workbench/editor/workspaceRecovery'

/** What a storage gives back for a snapshot. */
export function storedSnapshot(snapshot: CapturedSnapshot): WorkspaceRecoverySnapshot {
  const copy = { ...snapshot, drafts: snapshot.drafts.map(draft => ({ ...draft })) }
  joinTexts({ writers: [{ snapshot: copy }] })
  return structuredClone(copy) as WorkspaceRecoverySnapshot
}
