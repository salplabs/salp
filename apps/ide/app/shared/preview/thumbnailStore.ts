/**
 * App-level store for thumbnails made only of vanilla files. Keys are content
 * hashes (`vanillaThumbnailKey`), so entries never go stale; the oldest are
 * evicted beyond {@link LIMIT}. Lives in the app's IndexedDB, never in a
 * project.
 */
import type { StoredThumbnail, ThumbnailStore } from './featureThumbnails'
import { STORAGE_AREAS } from '@salpland/ide-runtime/protocol'

const DB_NAME = STORAGE_AREAS.thumbnails.path
const STORE = 'thumbnails'
const LIMIT = 4000

type Stored = StoredThumbnail & { at: number }

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result)
    value.onerror = () => reject(value.error ?? new Error('IndexedDB request failed'))
  })
}

let opened: Promise<IDBDatabase> | null = null
function database(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1)
    open.onupgradeneeded = () =>
      open.result.createObjectStore(STORE).createIndex('at', 'at', { unique: false })
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error ?? new Error('IndexedDB open failed'))
  }).catch(error => {
    opened = null
    throw error
  })
  return opened
}

async function evict(db: IDBDatabase) {
  const store = db.transaction(STORE, 'readwrite').objectStore(STORE)
  let excess = (await request(store.count())) - LIMIT
  if (excess <= 0) return
  const cursor = store.index('at').openCursor()
  await new Promise<void>((resolve, reject) => {
    cursor.onerror = () => reject(cursor.error)
    cursor.onsuccess = () => {
      const current = cursor.result
      if (!current || excess-- <= 0) return resolve()
      current.delete()
      current.continue()
    }
  })
}

/** The app's thumbnail store, or null where IndexedDB is unavailable (tests, workers). */
export function appThumbnailStore(): ThumbnailStore | null {
  if (typeof indexedDB === 'undefined') return null
  return {
    async read(key) {
      const db = await database()
      const stored = await request<Stored | undefined>(
        db.transaction(STORE, 'readonly').objectStore(STORE).get(key)
      )
      if (!stored) return null
      return {
        png: stored.png,
        pixelated: stored.pixelated,
        ...(stored.reads ? { reads: stored.reads } : {}),
        ...(stored.finds ? { finds: stored.finds } : {}),
        ...(stored.textures ? { textures: stored.textures } : {})
      }
    },
    async write(key, value) {
      const db = await database()
      await request(
        db
          .transaction(STORE, 'readwrite')
          .objectStore(STORE)
          .put(
            {
              png: value.png,
              pixelated: value.pixelated,
              ...(value.reads ? { reads: [...value.reads] } : {}),
              ...(value.finds ? { finds: value.finds } : {}),
              // Texture-file lookups too: a project image overriding one
              // answers another path, so the stored image draws again.
              ...(value.textures ? { textures: value.textures } : {}),
              at: Date.now()
            } satisfies Stored,
            key
          )
      )
      await evict(db).catch(() => {})
    }
  }
}
