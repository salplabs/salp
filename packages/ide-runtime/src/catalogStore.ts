import { STORAGE_AREAS } from '@salplabs/protocol'
import { transactionComplete } from './indexedDb'

const DB_NAME = STORAGE_AREAS.projectLibrary.path
const DB_VERSION = 1
const HANDLE_STORE = 'handles'
const META_STORE = 'catalog'

export type StoredHandleRecord = {
  id: string
  kind: 'project' | 'library'
  handle: FileSystemDirectoryHandle
}

export type CatalogMeta = {
  /** OPFS locations still being initialized, including interrupted attempts. */
  pendingOpfs?: string[]
  projects: import('./contracts').ProjectCatalogEntry[]
  libraries: import('./contracts').LinkedLibraryEntry[]
}

let cachedDb: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (cachedDb) return cachedDb
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
    request.onsuccess = () => {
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
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(HANDLE_STORE)) {
        db.createObjectStore(HANDLE_STORE, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE)
      }
    }
  }).catch(error => {
    if (cachedDb === pending) cachedDb = null
    throw error
  })
  cachedDb = pending
  return pending
}

function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

export async function loadCatalogMeta(): Promise<CatalogMeta> {
  const db = await openDb()
  const tx = db.transaction(META_STORE, 'readonly')
  const value = await req(tx.objectStore(META_STORE).get('meta'))
  return (
    (value as CatalogMeta | undefined) ?? {
      projects: [],
      libraries: []
    }
  )
}

/** Commit a synchronous metadata edit against the latest stored catalog.
 * Only projects and libraries surviving the edit retain their staged handles.
 */
export async function updateCatalogMeta(
  update: (meta: CatalogMeta) => void,
  handles: StoredHandleRecord[] = [],
  removedHandleIds: readonly string[] = []
): Promise<CatalogMeta> {
  const db = await openDb()
  return new Promise<CatalogMeta>((resolve, reject) => {
    const tx = db.transaction([META_STORE, HANDLE_STORE], 'readwrite')
    const store = tx.objectStore(META_STORE)
    const request = store.get('meta')
    let meta: CatalogMeta
    tx.oncomplete = () => resolve(meta)
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'))
    tx.onabort = () => reject(tx.error ?? new Error('Catalog update aborted'))
    request.onsuccess = () => {
      try {
        meta = (request.result as CatalogMeta | undefined) ?? { projects: [], libraries: [] }
        update(meta)
        store.put(meta, 'meta')
        for (const id of removedHandleIds) tx.objectStore(HANDLE_STORE).delete(id)
        const projects = new Map(meta.projects.map(project => [project.id, project]))
        for (const record of handles) {
          if (record.kind === 'library') {
            if (meta.libraries.some(library => library.id === record.id))
              tx.objectStore(HANDLE_STORE).put(record)
            continue
          }
          const project = projects.get(record.id)
          if (!project) continue
          try {
            tx.objectStore(HANDLE_STORE).put(record)
          } catch (error) {
            // Some browsers cannot clone OPFS handles; those reopen by path.
            if (!(
              project.origin === 'opfs' && (error as { name?: string })?.name === 'DataCloneError'
            ))
              throw error
          }
        }
      } catch (error) {
        tx.abort()
        reject(error)
      }
    }
  })
}

export async function putDirectoryHandle(
  id: string,
  kind: 'project' | 'library',
  handle: FileSystemDirectoryHandle
): Promise<void> {
  const db = await openDb()
  const tx = db.transaction(HANDLE_STORE, 'readwrite')
  tx.objectStore(HANDLE_STORE).put({ id, kind, handle } satisfies StoredHandleRecord)
  await transactionComplete(tx)
}

export async function getDirectoryHandle(id: string): Promise<FileSystemDirectoryHandle | null> {
  const db = await openDb()
  const tx = db.transaction(HANDLE_STORE, 'readonly')
  const record = (await req(tx.objectStore(HANDLE_STORE).get(id))) as StoredHandleRecord | undefined
  return record?.handle ?? null
}

export async function deleteDirectoryHandle(id: string): Promise<void> {
  const db = await openDb()
  const tx = db.transaction(HANDLE_STORE, 'readwrite')
  tx.objectStore(HANDLE_STORE).delete(id)
  await transactionComplete(tx)
}

export async function queryHandlePermission(
  handle: FileSystemDirectoryHandle,
  mode: 'read' | 'readwrite' = 'readwrite'
): Promise<PermissionState> {
  const permissioned = handle as FileSystemDirectoryHandle & {
    queryPermission?: (descriptor: { mode: string }) => Promise<PermissionState>
    requestPermission?: (descriptor: { mode: string }) => Promise<PermissionState>
  }
  if (typeof permissioned.queryPermission !== 'function') {
    return 'granted'
  }
  return permissioned.queryPermission({ mode })
}

export async function ensureHandlePermission(
  handle: FileSystemDirectoryHandle,
  mode: 'read' | 'readwrite' = 'readwrite'
): Promise<PermissionState> {
  const permissioned = handle as FileSystemDirectoryHandle & {
    queryPermission?: (descriptor: { mode: string }) => Promise<PermissionState>
    requestPermission?: (descriptor: { mode: string }) => Promise<PermissionState>
  }
  if (typeof permissioned.queryPermission !== 'function') {
    return 'granted'
  }
  let state = await permissioned.queryPermission({ mode })
  if (state === 'granted') {
    return state
  }
  if (typeof permissioned.requestPermission === 'function') {
    state = await permissioned.requestPermission({ mode })
  }
  return state
}
