import { afterEach, describe, expect, it, vi } from 'vitest'

/** The slice of IndexedDB the thumbnail store uses, cloning values as IndexedDB does. */
function fakeIndexedDb() {
  const rows = new Map<string, unknown>()
  const request = <T>(value: () => T) => {
    const pending: { result?: T; error: null; onsuccess?: () => void; onerror?: () => void } = {
      error: null
    }
    queueMicrotask(() => {
      pending.result = value()
      pending.onsuccess?.()
    })
    return pending
  }
  const store = {
    get: (key: string) => request(() => structuredClone(rows.get(key))),
    put: (value: unknown, key: string) => request(() => void rows.set(key, structuredClone(value))),
    count: () => request(() => rows.size),
    index: () => ({ openCursor: () => request(() => null) })
  }
  const db = {
    createObjectStore: () => ({ createIndex: () => {} }),
    transaction: () => ({ objectStore: () => store })
  }
  return {
    rows,
    open: () => {
      const opening: {
        result: typeof db
        onupgradeneeded?: () => void
        onsuccess?: () => void
      } = { result: db }
      queueMicrotask(() => {
        opening.onupgradeneeded?.()
        opening.onsuccess?.()
      })
      return opening
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('appThumbnailStore', () => {
  it('keeps every lookup a drawing made, texture-file lookups too', async () => {
    const fake = fakeIndexedDb()
    vi.stubGlobal('indexedDB', fake)
    const { appThumbnailStore } = await import('./thumbnailStore')
    const store = appThumbnailStore()!
    const value = {
      png: new Uint8Array([1, 2, 3]),
      pixelated: false,
      reads: ['__vanilla__/stable/1/r/resource_pack/blocks.json'],
      finds: [
        {
          params: { fileType: 'block', cacheKey: 'identifier', matches: ['minecraft:stone'] },
          paths: ['__vanilla__/stable/1/r/behavior_pack/blocks/stone.json']
        }
      ],
      textures: [
        {
          references: ['textures/blocks/stone'],
          paths: ['__vanilla__/stable/1/r/resource_pack/textures/blocks/stone.png']
        }
      ]
    }
    await store.write('key', value)
    expect(await store.read('key')).toEqual(value)
    expect(await store.read('missing')).toBeNull()
  })
})
