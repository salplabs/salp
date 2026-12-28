import { STORAGE_AREAS } from '@salpland/ide-runtime/protocol'
import type { WorkspaceRecoveryStorage } from './workspaceRecovery'

const DATABASE = STORAGE_AREAS.workspaceRecovery.path
const STORE = 'workspaces'
/** What drafts hold, apart from the records, which every checkpoint reads and writes. */
const CONTENTS = 'contents'
/** Shorter values stay in the record. */
const SMALL = 1024
const CONTENT_FIELDS = ['source', 'bytes', 'baseline', 'value'] as const

type ContentField = (typeof CONTENT_FIELDS)[number]
type StoredDraft = Partial<Record<ContentField, unknown>> & {
  /** Where the fields are that this one lacks. */
  contents?: Partial<Record<ContentField, string>>
}

export function uniqueRevision(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
}

function isSmall(value: unknown): boolean {
  if (typeof value === 'string') return value.length <= SMALL
  if (value instanceof Uint8Array) return value.byteLength <= SMALL
  return value === null || typeof value !== 'object'
}

/** The drafts of a record of either version, or none of one that others have to refuse. */
function draftsOf(record: unknown): StoredDraft[] {
  const { writers, drafts } = (record ?? {}) as { writers?: unknown; drafts?: unknown }
  if (Array.isArray(drafts)) return drafts
  if (!Array.isArray(writers)) return []
  return writers.flatMap(writer => {
    const held = (writer as { snapshot?: { drafts?: unknown } } | null)?.snapshot?.drafts
    return Array.isArray(held) ? held : []
  })
}

function contentIds(record: unknown): Set<string> {
  const ids = new Set<string>()
  for (const draft of draftsOf(record))
    if (draft?.contents) for (const id of Object.values(draft.contents)) ids.add(id)
  return ids
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** Puts the contents back into the drafts of a record that was just read. */
async function attachContents(record: unknown, contents: IDBObjectStore): Promise<void> {
  await Promise.all(
    draftsOf(record).map(async draft => {
      if (!draft?.contents) return
      const fields = Object.entries(draft.contents) as [ContentField, string][]
      const values = await Promise.all(fields.map(([, id]) => settled(contents.get(id))))
      fields.forEach(([field], index) => {
        if (values[index] === undefined)
          throw new Error('This workspace recovery snapshot is incomplete. It has been retained.')
        draft[field] = values[index]
      })
      delete draft.contents
    })
  )
}

/** A separate database keeps draft upgrades independent of project catalogs. */
export function createIndexedRecoveryStorage(): WorkspaceRecoveryStorage {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  /**
   * The texts that this window wrote last and where, so that a checkpoint writes only
   * those that have changed. All other contents can change in place.
   */
  let written = new Map<string, string>()
  let cachedDb: Promise<IDBDatabase> | null = null
  function open(): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined')
      return Promise.reject(new Error('Draft recovery storage is unavailable.'))
    if (cachedDb) return cachedDb
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      // Clients of version 1 put whole workspaces blindly, and those of version 2
      // would take drafts without contents for whole ones. The upgrade locks both out.
      const request = indexedDB.open(DATABASE, 3)
      let abandoned = false
      request.onupgradeneeded = () => {
        const names = request.result.objectStoreNames
        if (!names.contains(STORE))
          request.result.createObjectStore(STORE, { keyPath: 'projectKey' })
        if (!names.contains(CONTENTS)) request.result.createObjectStore(CONTENTS)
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
  /** Runs `work` in one transaction, which keeps all of its writes or none. */
  async function transact<T>(
    mode: IDBTransactionMode,
    failed: string,
    work: (records: IDBObjectStore, contents: IDBObjectStore) => Promise<T>
  ): Promise<T> {
    const database = await open()
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction([STORE, CONTENTS], mode)
      let result: T
      let failure: unknown
      const fail = () => reject(failure ?? transaction.error ?? new Error(failed))
      transaction.oncomplete = () => (failure === undefined ? resolve(result) : fail())
      transaction.onerror = fail
      transaction.onabort = fail
      work(transaction.objectStore(STORE), transaction.objectStore(CONTENTS)).then(
        value => {
          result = value
        },
        cause => {
          failure = cause
          try {
            transaction.abort()
          } catch {
            // It has ended by itself.
            fail()
          }
        }
      )
    })
  }
  /** Writes the contents of drafts that are not stored yet and takes them out of the record. */
  function detachContents(
    record: unknown,
    stored: ReadonlySet<string>,
    contents: IDBObjectStore
  ): { record: unknown; held: Map<string, string> } {
    const held = new Map<string, string>()
    const store = (value: unknown): string => {
      const known = typeof value === 'string' ? (held.get(value) ?? written.get(value)) : undefined
      const id =
        known !== undefined && (stored.has(known) || held.has(value as string))
          ? known
          : uniqueRevision()
      if (id !== known) contents.put(value, id)
      if (typeof value === 'string') held.set(value, id)
      return id
    }
    const detach = (draft: StoredDraft): StoredDraft => {
      if (draft.contents) return draft
      let next = draft
      for (const field of CONTENT_FIELDS) {
        if (isSmall(draft[field])) continue
        if (next === draft) next = { ...draft, contents: {} }
        next.contents![field] = store(draft[field])
        delete next[field]
      }
      return next
    }
    const { writers } = record as { writers: { snapshot: { drafts: StoredDraft[] } }[] }
    return {
      record: {
        ...(record as object),
        writers: writers.map(writer => ({
          ...writer,
          snapshot: { ...writer.snapshot, drafts: writer.snapshot.drafts.map(detach) }
        }))
      },
      held
    }
  }
  return {
    read: projectKey =>
      transact('readonly', 'Could not read workspace recovery.', async (records, contents) => {
        const record: unknown = await settled(records.get(projectKey))
        await attachContents(record, contents)
        return record
      }),
    async update(projectKey, change, options) {
      const held = await transact(
        'readwrite',
        'Could not save workspace recovery.',
        async (records, contents) => {
          const record: unknown = await settled(records.get(projectKey))
          const stored = contentIds(record)
          if (options?.withContents) await attachContents(record, contents)
          const next = change(record)
          if (next === undefined) return undefined
          const detached = detachContents(next, stored, contents)
          records.put(detached.record)
          const kept = contentIds(detached.record)
          for (const id of stored) if (!kept.has(id)) contents.delete(id)
          return detached.held
        }
      )
      if (held) written = held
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
