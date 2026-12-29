import { canvasDataUrl } from '~/shared/image/canvasDataUrl'
import { STORAGE_AREAS } from '@salpland/ide-runtime/protocol'

/** Persisted pack icons, keyed by catalog project id, so the Library can render them without file access. */
export type CachedPackIcon = {
  /** PNG data URL, or `null` when the project has no pack icon. */
  dataUrl: string | null
  /** Small sources are pixel art and render without smoothing. */
  pixelated: boolean
  updatedAt: number
}

const DB_NAME = STORAGE_AREAS.packIcons.path
const STORE = 'icons'
/** Longest edge kept in the cache; covers the largest Library icon at 2x. */
const PACK_ICON_CACHE_SIZE = 160

let cachedDb: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (cachedDb) return cachedDb
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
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
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'))
    request.onblocked = () => reject(new Error('IndexedDB open blocked'))
  }).catch(error => {
    if (cachedDb === pending) cachedDb = null
    throw error
  })
  cachedDb = pending
  return pending
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | null
): Promise<T | undefined> {
  if (typeof indexedDB === 'undefined') return undefined
  const db = await openDb()
  return new Promise<T | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE, mode)
    const request = run(tx.objectStore(STORE))
    tx.oncomplete = () => resolve(request ? request.result : undefined)
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

export async function loadPackIconCache(): Promise<Map<string, CachedPackIcon>> {
  const icons = new Map<string, CachedPackIcon>()
  await withStore('readonly', store => {
    const cursor = store.openCursor()
    cursor.onsuccess = () => {
      const current = cursor.result
      if (!current) return
      const icon = current.value as CachedPackIcon
      // Entries cached before placeholders were filtered still hold the scaffold's 1×1 image.
      icons.set(
        String(current.key),
        icon.dataUrl && isPlaceholderPng(icon.dataUrl) ? { ...icon, dataUrl: null } : icon
      )
      current.continue()
    }
    return null
  })
  return icons
}

export async function storePackIcon(projectId: string, icon: CachedPackIcon): Promise<void> {
  await withStore('readwrite', store => store.put(icon, projectId))
}

export async function deletePackIcons(projectIds: string[]): Promise<void> {
  if (projectIds.length === 0) return
  await withStore('readwrite', store => {
    for (const id of projectIds) store.delete(id)
    return null
  })
}

/** Reads the PNG header's width and height (bytes 16–23) without decoding the image. */
export function isPlaceholderPng(dataUrl: string): boolean {
  const base64 = dataUrl.startsWith('data:image/png;base64,') ? dataUrl.slice(22, 54) : ''
  if (base64.length < 32) return false
  const header = atob(base64)
  const size = (offset: number) =>
    ((header.charCodeAt(offset) << 24) |
      (header.charCodeAt(offset + 1) << 16) |
      (header.charCodeAt(offset + 2) << 8) |
      header.charCodeAt(offset + 3)) >>>
    0
  return size(16) <= 1 && size(20) <= 1
}

function bytesToDataUrl(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:image/png;base64,${btoa(binary)}`
}

/** Encodes a pack icon as a compact PNG data URL, downscaling large sources. */
export async function packIconToCacheEntry(bytes: Uint8Array): Promise<CachedPackIcon> {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: 'image/png' }))
  try {
    const longest = Math.max(bitmap.width, bitmap.height)
    // The scaffold writes a 1×1 placeholder; the project monogram reads better than a solid square.
    if (longest <= 1) return { dataUrl: null, pixelated: false, updatedAt: Date.now() }
    const pixelated = longest <= 64
    if (longest <= PACK_ICON_CACHE_SIZE) {
      return { dataUrl: bytesToDataUrl(bytes), pixelated, updatedAt: Date.now() }
    }
    const scale = PACK_ICON_CACHE_SIZE / longest
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas 2D is unavailable')
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return { dataUrl: await canvasDataUrl(canvas), pixelated, updatedAt: Date.now() }
  } finally {
    bitmap.close()
  }
}
