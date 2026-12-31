import { STORAGE_AREAS, type StorageEntry } from '@salplabs/protocol'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { browserDatabaseOf, clearBrowserDatabase, measureBrowserEntries } from './browserStorage'

import { deleteDirectoryHandle, putDirectoryHandle } from './catalogStore'

const entry = (id: string, backend: StorageEntry['backend']): StorageEntry => ({
  id,
  area: 'packIcons',
  areaLabel: 'Pack icons',
  scope: 'device',
  backend,
  label: 'Pack icons',
  bytes: 0,
  rebuildable: true,
  removable: true,
  inUse: false
})

afterEach(() => vi.unstubAllGlobals())

it('names browser databases only for browser storage entries', () => {
  expect(browserDatabaseOf(`${STORAGE_AREAS.packIcons.path}:`)).toBe(STORAGE_AREAS.packIcons.path)
  expect(browserDatabaseOf(`${STORAGE_AREAS.vanilla.path}:stable_1.21.90`)).toBeUndefined()
  expect(browserDatabaseOf('unknown:')).toBeUndefined()
})

it('keeps file entries and drops browser databases that were never created', async () => {
  const open = vi.fn()
  vi.stubGlobal('indexedDB', { databases: async () => [], open })
  const files = entry(`${STORAGE_AREAS.vanilla.path}:stable_1`, 'files')
  const database = entry(`${STORAGE_AREAS.packIcons.path}:`, 'browserDatabase')
  expect(await measureBrowserEntries([files, database])).toEqual([files])
  // Opening a missing database would create it without its owner's stores.
  expect(open).not.toHaveBeenCalled()
})

it('reports a commit abort after successful clear, handle write and delete requests', async () => {
  const failure = new DOMException('Storage full', 'QuotaExceededError')
  const name = STORAGE_AREAS.packIcons.path
  const database = {
    objectStoreNames: ['icons'],
    close: vi.fn(),
    transaction() {
      const tx = {
        error: failure,
        onabort: null as (() => void) | null,
        objectStore: () => ({ clear: write, put: write, delete: write })
      }
      function write() {
        const request = { onsuccess: null as (() => void) | null }
        queueMicrotask(() => {
          request.onsuccess?.()
          queueMicrotask(() => tx.onabort?.())
        })
        return request
      }
      return tx
    }
  }
  vi.stubGlobal('indexedDB', {
    databases: async () => [{ name }],
    open() {
      const request = { result: database, onsuccess: null as (() => void) | null }
      queueMicrotask(() => request.onsuccess?.())
      return request
    }
  })
  // All simulated events above run before the next task. An ignored abort leaves the promise pending.
  const nextTask = new Promise<string>(resolve => setTimeout(() => resolve('pending'), 0))
  const operations = [
    clearBrowserDatabase(name),
    putDirectoryHandle('one', 'project', {} as FileSystemDirectoryHandle),
    deleteDirectoryHandle('two')
  ]
  const results = await Promise.all(
    operations.map(operation => Promise.race([operation.catch(error => error), nextTask]))
  )
  expect(results).toEqual([failure, failure, failure])
  expect(database.close).toHaveBeenCalledOnce()
})
