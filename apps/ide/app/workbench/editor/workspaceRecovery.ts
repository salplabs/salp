import { recoveryStorage } from '#host/recovery'
import type { EditorGroup } from './ideGroups'
import type { EditorRecoveryDraft, SerializedEditorTab } from './editorTabRecovery'
import type { SerializedTabState } from './tabState'
import type { SerializedTabGroup } from './tabGroups'
import { STORAGE_AREAS } from '@salpland/ide-runtime/protocol'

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

export type WorkspaceRecoveryStore = {
  load(projectKey: string): Promise<WorkspaceRecoverySnapshot | null>
  /**
   * Start the next `load(projectKey)` early, e.g. while the project itself opens.
   * The matching load returns this result; any other load runs normally.
   */
  prefetch?(projectKey: string): void
  save(snapshot: WorkspaceRecoverySnapshot): Promise<void>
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
  writers: RecoveryWriter[]
}

/** update must read, transform, and replace a record in one transaction. */
export type WorkspaceRecoveryStorage = {
  read(projectKey: string): Promise<unknown>
  /** An undefined result keeps the current record without writing. */
  update(projectKey: string, change: (stored: unknown) => unknown): Promise<void>
  retainWriter?(writerId: string): Promise<() => void | Promise<void>>
  /** Lock a sole inactive writer only if the journal still matches the last read. */
  adoptWriter?(projectKey: string, writerId: string): Promise<(() => Promise<void>) | null>
  /** Run while holding an inactive writer's lock; false means it is still live. */
  claimWriter?(writerId: string, claim: () => Promise<void>): Promise<boolean>
}

const DATABASE = STORAGE_AREAS.workspaceRecovery.path
const STORE = 'workspaces'
const LEGACY_WRITER = 'legacy-v1'

function uniqueRevision(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
}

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

/** A separate database keeps draft upgrades independent of project catalogs. */
function createIndexedRecoveryStorage(): WorkspaceRecoveryStorage {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  let cachedDb: Promise<IDBDatabase> | null = null
  function open(): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined')
      return Promise.reject(new Error('Draft recovery storage is unavailable.'))
    if (cachedDb) return cachedDb
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      // Older clients use database version 1 and blind whole-workspace puts.
      // Prevent those clients from erasing the writer records after upgrade.
      const request = indexedDB.open(DATABASE, 2)
      let abandoned = false
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE))
          request.result.createObjectStore(STORE, { keyPath: 'projectKey' })
      }
      request.onerror = () =>
        reject(request.error ?? new Error('Could not open draft recovery storage.'))
      request.onblocked = () => {
        abandoned = true
        reject(new Error('Another Salp window is blocking draft recovery storage.'))
      }
      request.onsuccess = () => {
        if (abandoned) {
          request.result.close()
          return
        }
        const db = request.result
        const release = () => {
          if (cachedDb === pending) cachedDb = null
        }
        db.onclose = release
        db.onversionchange = () => {
          release()
          db.close()
        }
        resolve(db)
      }
    }).catch(error => {
      if (cachedDb === pending) cachedDb = null
      throw error
    })
    cachedDb = pending
    return pending
  }
  return {
    async read(projectKey) {
      const database = await open()
      return new Promise((resolve, reject) => {
        const transaction = database.transaction(STORE, 'readonly')
        const request = transaction.objectStore(STORE).get(projectKey)
        transaction.oncomplete = () => resolve(request.result)
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Could not read workspace recovery.'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Workspace recovery read was aborted.'))
      })
    },
    async update(projectKey, change) {
      const database = await open()
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(STORE, 'readwrite')
        let failure: unknown
        const records = transaction.objectStore(STORE)
        const request = records.get(projectKey)
        request.onsuccess = () => {
          try {
            const next = change(request.result)
            if (next !== undefined) records.put(next)
          } catch (cause) {
            failure = cause
            transaction.abort()
          }
        }
        transaction.oncomplete = () => resolve()
        transaction.onerror = () =>
          reject(failure ?? transaction.error ?? new Error('Could not save workspace recovery.'))
        transaction.onabort = () =>
          reject(failure ?? transaction.error ?? new Error('Workspace recovery write was aborted.'))
      })
    },
    async retainWriter(writerId) {
      if (!locks) return () => {}
      return await new Promise<() => void | Promise<void>>((resolve, reject) => {
        // The browser releases this lock when its window closes or crashes.
        // A fresh store always gets a fresh UUID, including duplicated tabs.
        void locks
          .request(`salp-recovery-writer:${writerId}`, async () => {
            await new Promise<void>(release => {
              resolve(release)
            })
          })
          .catch(reject)
      })
    },
    async claimWriter(writerId, claim) {
      // Without a liveness primitive, preserving an old copy is safer than
      // claiming a journal that another window might still need.
      if (!locks) return false
      let acquired = false
      try {
        return await locks.request(
          `salp-recovery-writer:${writerId}`,
          { ifAvailable: true },
          async lock => {
            if (lock === null) return false
            acquired = true
            await claim()
            return true
          }
        )
      } catch (cause) {
        if (acquired) throw cause
        return false
      }
    }
  }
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
        await storage.update(projectKey, (stored): RecoveryRecord | undefined => {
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
        })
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
  return (
    left !== null &&
    right !== null &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}
