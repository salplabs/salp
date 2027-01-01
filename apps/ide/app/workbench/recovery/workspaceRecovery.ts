import { SerialQueue } from '@salplabs/task-queue'
import { recoveryStorage } from '#host/recovery'
import type { EditorGroup } from '~/workbench/tabs/ideGroups'
import type { EditorRecoveryDraft, SerializedEditorTab } from '~/workbench/tabs/editorTabRecovery'
import type { SerializedTabState } from '~/workbench/tabs/tabState'
import type { SerializedTabGroup } from '~/workbench/tabs/tabGroups'
import type { SourceText } from '~/workbench/editor/sourceText'
import { uniqueId } from './indexedRecoveryStorage'

export type RecoveryDraft = EditorRecoveryDraft

export type RecoveryLayout = {
  groups: EditorGroup[]
  tabGroups: SerializedTabGroup[]
  focusedGroupId: string
  /** Media URLs are regenerated from the current project when restoring. */
  tabs: SerializedEditorTab[]
  /** Paths of the text files that have a tab. */
  documents: string[]
}

/** Everything that comes back when a project opens. */
export type RecoveredWork = RecoveryLayout & {
  /** By the ID of the tab. */
  viewStates: Record<string, SerializedTabState>
  /** The newest is last. A file can have several if they were made in different windows. */
  drafts: RecoveryDraft[]
}

/** A draft that is about to be stored. Its text is only read where it has changed. */
export type CapturedDraft =
  | RecoveryDraft
  | (Omit<Extract<RecoveryDraft, { kind: 'text' }>, 'source'> & { source: string | SourceText })

/** The path of an unsaved file, or a number for a stored draft that could not be opened. */
export type DraftId = string | number

/** What differs from the last save. `null` removes an entry. */
export type RecoveryChange = {
  layout?: RecoveryLayout
  viewStates: ReadonlyMap<string, SerializedTabState | null>
  drafts: ReadonlyMap<DraftId, CapturedDraft | null>
}

/** What one window has stored for a project. Only this window writes it. */
export type WindowCopy = {
  windowId: string
  /** Differs for every save of the window. */
  updatedAt: number
  layout: RecoveryLayout
  viewStates: Record<string, SerializedTabState>
  drafts: RecoveryDraft[]
}

export type RecoverySave = {
  projectKey: string
  windowId: string
  updatedAt: number
  change: RecoveryChange
  /** Set if `change` is everything: it replaces the copy of the window and deletes these others. */
  replaces?: readonly string[]
}

type Release = () => void | Promise<void>

/** Where the copies of all windows are. */
export type WorkspaceRecoveryStorage = {
  read(projectKey: string): Promise<WindowCopy[]>
  /**
   * Stores all of it or nothing. False if the window has no copy that the change could apply to, for
   * example because the user deleted the site data.
   */
  save(save: RecoverySave): Promise<boolean>
  /** Marks a window as open until it releases the lock, closes or crashes. */
  lockWindow(windowId: string): Promise<Release>
  /** Locks the copy of a closed window. Null if the window is open or wrote after `copy` was read. */
  takeOver(projectKey: string, copy: WindowCopy): Promise<Release | null>
}

export type WorkspaceRecoveryStore = {
  load(projectKey: string): Promise<RecoveredWork | null>
  /**
   * Start the next `load(projectKey)` early, e.g. while the project itself opens.
   * The matching load returns this result; any other load runs normally.
   */
  prefetch?(projectKey: string): void
  /**
   * Stores what changed. The first save after a load has to be `complete`: it replaces everything
   * that the load returned, except for the copies of other open windows. False if only a complete
   * save can help, because the copy of this window is gone.
   */
  save(projectKey: string, change: RecoveryChange, complete: boolean): Promise<boolean>
  dispose?(): Promise<void>
}

function mergeCopies(copies: readonly WindowCopy[]): RecoveredWork | null {
  const ordered = copies.toSorted((left, right) => left.updatedAt - right.updatedAt)
  const latest = ordered.at(-1)
  return latest
    ? {
        ...latest.layout,
        viewStates: latest.viewStates,
        drafts: ordered.flatMap(copy => copy.drafts)
      }
    : null
}

/**
 * Each window writes a copy of its own. It takes over the copies of closed windows while it loads,
 * and deletes them with its first save. So nothing is lost if it closes before that.
 */
export function createWorkspaceRecoveryStore(
  storage: WorkspaceRecoveryStorage = recoveryStorage()
): WorkspaceRecoveryStore {
  const windowId = uniqueId()
  let windowLock: Promise<Release> | null = null
  const lockWindow = () =>
    (windowLock ??= storage.lockWindow(windowId).catch(error => {
      windowLock = null
      throw error
    }))
  /** The copies of closed windows that this one has locked. */
  let taken: { projectKey: string; locks: Map<string, Release> } | null = null
  let updatedAt = 0
  const writes = new SerialQueue({ defer: true })
  let disposal: Promise<void> | null = null
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    if (disposal) return Promise.reject(new Error('Workspace recovery storage is closed.'))
    return writes.enqueue(operation)
  }
  async function releaseTaken(): Promise<void> {
    const locks = taken?.locks.values() ?? []
    taken = null
    await Promise.all([...locks].map(release => release()))
  }

  const takeCopies = (projectKey: string): Promise<RecoveredWork | null> =>
    serialize(async () => {
      await lockWindow()
      if (taken?.projectKey !== projectKey) await releaseTaken()
      const { locks } = (taken ??= { projectKey, locks: new Map() })
      const copies = await storage.read(projectKey)
      let areFinal = true
      for (const copy of copies) {
        if (copy.windowId === windowId || locks.has(copy.windowId)) continue
        const release = await storage.takeOver(projectKey, copy)
        if (release) locks.set(copy.windowId, release)
        else areFinal = false
      }
      // A window that is still open may have written more since.
      return mergeCopies(areFinal ? copies : await storage.read(projectKey))
    })
  let prefetched: { projectKey: string; result: Promise<RecoveredWork | null> } | null = null

  // The lock is independent of the project: take it while the workbench builds.
  void lockWindow().catch(() => undefined)
  return {
    load(projectKey) {
      const early = prefetched
      prefetched = null
      return early?.projectKey === projectKey ? early.result : takeCopies(projectKey)
    },
    prefetch(projectKey) {
      if (prefetched || disposal) return
      const result = takeCopies(projectKey)
      result.catch(() => undefined)
      prefetched = { projectKey, result }
    },
    save: (projectKey, change, complete) =>
      serialize(async () => {
        await lockWindow()
        updatedAt = Math.max(Date.now(), updatedAt + 1)
        const own = taken?.projectKey === projectKey ? [...taken.locks.keys()] : []
        const isStored = await storage.save({
          projectKey,
          windowId,
          updatedAt,
          change,
          ...(complete ? { replaces: own } : {})
        })
        if (isStored && complete && own.length) await releaseTaken()
        return isStored
      }),
    dispose() {
      disposal ??= (async () => {
        await writes.pending?.catch(() => {})
        const release = await windowLock
        await Promise.all([release?.(), releaseTaken()])
      })()
      return disposal
    }
  }
}

export function sameRecoveryBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (left === null || right === null || left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  return true
}
