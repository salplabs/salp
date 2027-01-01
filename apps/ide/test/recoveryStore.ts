import { vi } from 'vitest'
import { joinText } from '~/workbench/recovery/indexedRecoveryStorage'
import type {
  DraftId,
  RecoveredWork,
  RecoveryChange,
  RecoveryDraft,
  WorkspaceRecoveryStore
} from '~/workbench/recovery/workspaceRecovery'

type Stored = { work: RecoveredWork; drafts: Map<DraftId, RecoveryDraft> }

/** Keeps the work of each project in memory, as a storage would give it back. */
export function memoryRecoveryStore(initial: RecoveredWork | null = null) {
  const projects = new Map<string, Stored>()
  let last: Stored | undefined
  if (initial) last = { work: initial, drafts: new Map(initial.drafts.entries()) }
  const load = vi.fn(async (projectKey: string): Promise<RecoveredWork | null> => {
    const stored = projects.get(projectKey) ?? (projects.size ? undefined : last)
    return stored ? structuredClone(stored.work) : null
  })
  const save = vi.fn(
    async (projectKey: string, change: RecoveryChange, complete: boolean): Promise<boolean> => {
      const before = complete ? undefined : projects.get(projectKey)
      if (!before && !complete) return false
      const drafts = new Map(before?.drafts)
      const viewStates = { ...before?.work.viewStates }
      for (const [id, draft] of change.drafts)
        if (draft) drafts.set(id, structuredClone(joinText(draft)))
        else drafts.delete(id)
      for (const [id, state] of change.viewStates)
        if (state) viewStates[id] = structuredClone(state)
        else delete viewStates[id]
      const layout = structuredClone(change.layout) ?? before!.work
      last = { work: { ...layout, viewStates, drafts: [...drafts.values()] }, drafts }
      projects.set(projectKey, last)
      return true
    }
  )
  return {
    load,
    save,
    /** What is stored for the project that was saved last, or for another one. */
    snapshot: (projectKey?: string) =>
      (projectKey === undefined ? last : projects.get(projectKey))?.work ?? null,
    forget: () => projects.clear()
  } satisfies WorkspaceRecoveryStore & Record<string, unknown>
}
