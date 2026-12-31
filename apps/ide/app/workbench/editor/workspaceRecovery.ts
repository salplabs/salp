import { recoveryStorage } from '#host/recovery'
import type { EditorGroup } from './ideGroups'
import type { EditorRecoveryDraft, SerializedEditorTab } from './editorTabRecovery'
import type { SerializedTabState } from './tabState'
import type { SerializedTabGroup } from './tabGroups'
import type { SourceText } from './sourceText'
import { createIndexedRecoveryStorage, uniqueRevision } from './indexedRecoveryStorage'

export type RecoveryDraft = EditorRecoveryDraft

export type WorkspaceRecoverySnapshot = {
  version: 1
  projectKey: string
  updatedAt: number
  groups: EditorGroup[]
  /** Optional for backwards-compatible migration of older feature-tab layouts. */
  tabGroups?: SerializedTabGroup[]
  focusedGroupId: string
  /** Media URLs are regenerated from the current project when restoring. */
  tabs: SerializedEditorTab[]
  documents: Array<{ id: string; path: string }>
  viewStates: Record<string, SerializedTabState>
  drafts: RecoveryDraft[]
}

/** A draft that is about to be stored. Its text is only read where it has changed. */
export type CapturedDraft =
  | RecoveryDraft
  | (Omit<Extract<RecoveryDraft, { kind: 'text' }>, 'source'> & { source: string | SourceText })

export type CapturedSnapshot = Omit<WorkspaceRecoverySnapshot, 'drafts'> & {
  drafts: CapturedDraft[]
}

export type WorkspaceRecoveryStore = {
  load(projectKey: string): Promise<WorkspaceRecoverySnapshot | null>
  /**
   * Start the next `load(projectKey)` early, e.g. while the project itself opens.
   * The matching load returns this result; any other load runs normally.
   */
  prefetch?(projectKey: string): void
  save(snapshot: CapturedSnapshot): Promise<void>
  dispose?(): Promise<void>
}

type RecoveryWriter = {
  writerId: string
  revision: string
  snapshot: WorkspaceRecoverySnapshot
}

type RecoveryRecord = {
  version: 2
  projectKey: string
  writers: (Omit<RecoveryWriter, 'snapshot'> & { snapshot: CapturedSnapshot })[]
}

/** update must read, transform, and replace a record in one transaction. */
export type WorkspaceRecoveryStorage = {
  read(projectKey: string): Promise<unknown>
  /**
   * An undefined result keeps the current record without writing. The drafts that
   * `change` gets may lack their contents, which it can only move along, unless it
   * asks for them.
   */
  update(
    projectKey: string,
    change: (stored: unknown) => unknown,
    options?: { withContents: boolean }
  ): Promise<void>
  retainWriter?(writerId: string): Promise<() => void | Promise<void>>
  /** Lock a sole inactive writer only if the journal still matches the last read. */
  adoptWriter?(projectKey: string, writerId: string): Promise<(() => Promise<void>) | null>
  /** Run while holding an inactive writer's lock; false means it is still live. */
  claimWriter?(writerId: string, claim: () => Promise<void>): Promise<boolean>
}

const LEGACY_WRITER = 'legacy-v1'

function validSnapshot(value: unknown, projectKey: string): value is WorkspaceRecoverySnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as Partial<WorkspaceRecoverySnapshot>
  return (
    snapshot.version === 1 &&
    snapshot.projectKey === projectKey &&
    Number.isFinite(snapshot.updatedAt) &&
    typeof snapshot.focusedGroupId === 'string' &&
    Array.isArray(snapshot.drafts) &&
    Array.isArray(snapshot.tabs) &&
    Array.isArray(snapshot.groups) &&
    (snapshot.tabGroups === undefined || Array.isArray(snapshot.tabGroups)) &&
    Array.isArray(snapshot.documents) &&
    snapshot.viewStates !== null &&
    typeof snapshot.viewStates === 'object'
  )
}

export function readWriters(stored: unknown, projectKey: string): RecoveryWriter[] {
  if (stored === undefined || stored === null) return []
  if (validSnapshot(stored, projectKey)) {
    // The exact contents are the legacy revision: a still-open older client
    // must not be mistaken for the version this reader originally observed.
    return [{ writerId: LEGACY_WRITER, revision: JSON.stringify(stored), snapshot: stored }]
  }
  if (
    typeof stored === 'object' &&
    'version' in stored &&
    stored.version === 2 &&
    'projectKey' in stored &&
    stored.projectKey === projectKey &&
    'writers' in stored &&
    Array.isArray(stored.writers)
  ) {
    const writers = stored.writers as RecoveryWriter[]
    const identities = new Set<string>()
    let valid = true
    for (const writer of writers) {
      if (
        !writer ||
        typeof writer.writerId !== 'string' ||
        typeof writer.revision !== 'string' ||
        !validSnapshot(writer.snapshot, projectKey) ||
        identities.has(writer.writerId)
      ) {
        valid = false
        break
      }
      identities.add(writer.writerId)
    }
    if (valid) return writers
  }
  throw new Error(
    'This workspace recovery snapshot uses an unsupported format. It has been retained.'
  )
}

function mergeSnapshots(writers: RecoveryWriter[]): WorkspaceRecoverySnapshot | null {
  if (!writers.length) return null
  // Stable ordering also preserves commit order when timestamps are equal.
  const ordered = [...writers].sort(
    (left, right) => left.snapshot.updatedAt - right.snapshot.updatedAt
  )
  const latest = ordered[ordered.length - 1]!.snapshot
  return { ...latest, drafts: ordered.flatMap(writer => writer.snapshot.drafts) }
}

/** Each window publishes its own copy and only claims inactive, unchanged copies it loaded. */
export function createWorkspaceRecoveryStore(
  storage: WorkspaceRecoveryStorage = recoveryStorage(createIndexedRecoveryStorage(), readWriters)
): WorkspaceRecoveryStore {
  const writerId = uniqueRevision()
  let retainedWriter: Promise<() => void | Promise<void>> | null = null
  const retainWriter = () =>
    (retainedWriter ??= (storage.retainWriter?.(writerId) ?? Promise.resolve(() => {})).catch(
      error => {
        retainedWriter = null
        throw error
      }
    ))
  // Keep the sole previous writer locked until the first checkpoint. Opening
  // a workspace then needs no draft re-encoding, file replacement or fsync.
  let adopted: { key: string; id: string; revision: string; release(): Promise<void> } | undefined
  let tail: Promise<unknown> = Promise.resolve()
  let disposed = false
  let disposal: Promise<void> | null = null
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    if (disposed) return Promise.reject(new Error('Workspace recovery storage is closed.'))
    const result = tail.then(operation, operation)
    tail = result.catch(() => undefined)
    return result
  }
  let prefetched: {
    projectKey: string
    result: Promise<WorkspaceRecoverySnapshot | null>
  } | null = null
  const load = (projectKey: string) => {
    const early = prefetched
    prefetched = null
    if (early?.projectKey === projectKey) return early.result
    return loadNow(projectKey)
  }
  const loadNow = (projectKey: string): Promise<WorkspaceRecoverySnapshot | null> =>
    serialize(async () => {
      await retainWriter()
      const writers = readWriters(await storage.read(projectKey), projectKey)
      const sole = writers.length === 1 ? writers[0] : undefined
      if (sole && sole.writerId !== writerId && !adopted && storage.adoptWriter) {
        const release = await storage.adoptWriter(projectKey, sole.writerId)
        if (release) {
          adopted = { key: projectKey, id: sole.writerId, revision: sole.revision, release }
          return sole.snapshot
        }
        // Never take a writer that was live at load time, even if it exits now.
        return mergeSnapshots(readWriters(await storage.read(projectKey), projectKey))
      }
      const observed = new Map(
        writers
          .filter(writer => writer.writerId !== writerId)
          .map(writer => [writer.writerId, writer.revision])
      )
      let snapshot: WorkspaceRecoverySnapshot | null = null
      // Claim only during load, before replay/discard decisions. A foreign
      // writer that was live when loaded keeps its copy even if it later exits.
      // Holding orphan locks through the transaction prevents two new windows
      // from both adopting and subsequently discarding the same old journal.
      const claim = async (ids: string[], acquired: Set<string>): Promise<void> => {
        const id = ids[0]
        if (id !== undefined) {
          if (
            storage.claimWriter &&
            (await storage.claimWriter(id, () => claim(ids.slice(1), new Set([...acquired, id]))))
          )
            return
          return claim(ids.slice(1), acquired)
        }
        const revision = uniqueRevision()
        const adopt = (stored: unknown): RecoveryRecord | undefined => {
          const current = readWriters(stored, projectKey)
          snapshot = mergeSnapshots(current)
          const moved = current.filter(
            writer =>
              writer.writerId === writerId ||
              (acquired.has(writer.writerId) && observed.get(writer.writerId) === writer.revision)
          )
          if (!moved.some(writer => writer.writerId !== writerId)) return undefined
          const ownSnapshot = mergeSnapshots(moved)!
          return {
            version: 2,
            projectKey,
            writers: [
              ...current.filter(writer => !moved.includes(writer)),
              { writerId, revision, snapshot: ownSnapshot }
            ]
          }
        }
        await storage.update(projectKey, adopt, { withContents: true })
      }
      await claim([...observed.keys()], new Set())
      return snapshot
    })
  // The writer lock is independent of the project: take it while the workbench builds.
  void retainWriter().catch(() => undefined)
  return {
    load,
    prefetch(projectKey) {
      if (prefetched || disposed) return
      const result = loadNow(projectKey)
      result.catch(() => undefined)
      prefetched = { projectKey, result }
    },
    save: snapshot =>
      serialize(async () => {
        await retainWriter()
        if (!validSnapshot(snapshot, snapshot.projectKey))
          throw new Error('Cannot save an invalid workspace recovery snapshot.')
        const revision = uniqueRevision()
        const previous = adopted?.key === snapshot.projectKey ? adopted : undefined
        await storage.update(snapshot.projectKey, (stored): RecoveryRecord => ({
          version: 2,
          projectKey: snapshot.projectKey,
          writers: [
            ...readWriters(stored, snapshot.projectKey).filter(
              writer =>
                writer.writerId !== writerId &&
                !(writer.writerId === previous?.id && writer.revision === previous.revision)
            ),
            { writerId, revision, snapshot }
          ]
        }))
        if (previous) {
          adopted = undefined
          await previous.release()
        }
      }),
    dispose() {
      disposal ??= (async () => {
        disposed = true
        await tail
        const release = await retainedWriter
        await Promise.all([release?.(), adopted?.release()])
      })()
      return disposal
    }
  }
}

export { isRecoveryPath as validRecoveryPath } from './editorTabRecovery'

export function sameRecoveryBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (left === null || right === null || left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  return true
}
