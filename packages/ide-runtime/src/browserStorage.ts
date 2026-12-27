import { STORAGE_AREAS, type StorageEntry } from '@salpland/protocol'
import { transactionComplete } from './indexedDb'

/** The browser database a storage entry id names, if it names one. */
export function browserDatabaseOf(id: string): string | undefined {
  const path = id.slice(0, id.lastIndexOf(':'))
  return Object.values(STORAGE_AREAS).find(
    area => area.backend === 'browserDatabase' && area.path === path
  )?.path
}

function request<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** Open an existing database without creating it: a database opened here
 * before its owner would skip the owner's upgrade and lack its stores. */
async function openExisting(name: string): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') return
  const databases = await indexedDB.databases()
  if (!databases.some(database => database.name === name)) return
  const opening = indexedDB.open(name)
  // Deleted since it was listed: abort rather than create it without its owner's stores.
  opening.onupgradeneeded = () => opening.transaction?.abort()
  return request(opening).catch(cause => {
    if (cause instanceof DOMException && cause.name === 'AbortError') return undefined
    throw cause
  })
}

/** Rough bytes of one stored value: binary and text exactly, other values by their JSON. */
function valueBytes(value: unknown): number {
  if (value instanceof Blob) return value.size
  if (value instanceof ArrayBuffer) return value.byteLength
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (typeof value === 'string') return value.length * 2
  if (value === null || typeof value !== 'object') return 8
  let bytes = 0
  for (const child of Object.values(value)) bytes += valueBytes(child)
  return bytes
}

/** Bytes and records of one browser database; `undefined` when it does not exist. */
async function measureBrowserDatabase(
  name: string
): Promise<{ bytes: number; files: number } | undefined> {
  const database = await openExisting(name)
  if (!database) return
  try {
    const stores = [...database.objectStoreNames]
    if (!stores.length) return { bytes: 0, files: 0 }
    const transaction = database.transaction(stores, 'readonly')
    let bytes = 0
    let files = 0
    // One record at a time: agent images and drafts may not fit in memory at once.
    await Promise.all(
      stores.map(
        store =>
          new Promise<void>((resolve, reject) => {
            const cursor = transaction.objectStore(store).openCursor()
            cursor.onerror = () => reject(cursor.error)
            cursor.onsuccess = () => {
              const current = cursor.result
              if (!current) return resolve()
              files += 1
              bytes += valueBytes(current.value)
              current.continue()
            }
          })
      )
    )
    return { bytes, files }
  } finally {
    database.close()
  }
}

/** Empty every store of a browser database. Clearing keeps its schema, so
 * its owner's open connection goes on working. */
export async function clearBrowserDatabase(name: string): Promise<void> {
  // Like the service for files: data Salp needs to keep working is listed only.
  const area = Object.values(STORAGE_AREAS).find(
    area => area.backend === 'browserDatabase' && area.path === name
  )
  if (!area?.removable) throw new Error(`'${name}' is not a removable storage entry`)
  const database = await openExisting(name)
  if (!database) return
  try {
    const stores = [...database.objectStoreNames]
    if (!stores.length) return
    const transaction = database.transaction(stores, 'readwrite')
    for (const store of stores) transaction.objectStore(store).clear()
    await transactionComplete(transaction)
  } finally {
    database.close()
  }
}

/** Fill in browser database sizes, dropping databases that do not exist or are empty. */
export async function measureBrowserEntries(entries: StorageEntry[]): Promise<StorageEntry[]> {
  const measured = await Promise.all(
    entries.map(async entry => {
      if (entry.backend !== 'browserDatabase') return entry
      const database = browserDatabaseOf(entry.id)
      const size = database
        ? await measureBrowserDatabase(database).catch(() => undefined)
        : undefined
      return size?.files ? { ...entry, ...size } : undefined
    })
  )
  return measured.filter(entry => entry !== undefined)
}
