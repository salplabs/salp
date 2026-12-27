import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'
import {
  DURABLE_ASSET_CACHE_PREFIXES,
  WASM_ASSET_CACHE,
  BEDROCK_ASSET_CACHE
} from './durableAssetCache'

type Listener = (event: { waitUntil: (promise: Promise<unknown>) => void }) => void

/** Evaluate the real service worker script against a fake scope and cache list. */
function loadServiceWorker(cacheKeys: string[]) {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../apps/ide/public/sw.js'),
    'utf8'
  )
  const listeners = new Map<string, Listener>()
  const deleted: string[] = []
  const scope = {
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: () => {},
    clients: { claim: () => {} },
    location: { origin: 'https://example.test' },
    caches: {
      keys: async () => cacheKeys,
      delete: async (key: string) => {
        deleted.push(key)
        return true
      }
    }
  }
  runInNewContext(source, { ...scope, self: scope, caches: scope.caches, URL })
  return { listeners, deleted }
}

describe('PWA service worker durable cache preserve list', () => {
  it('preserves durable and current shell caches while evicting the pre-website shell', async () => {
    const { listeners, deleted } = loadServiceWorker([
      BEDROCK_ASSET_CACHE,
      WASM_ASSET_CACHE,
      'salp-ide-v1',
      'salp-ide-v2',
      'legacy-cache'
    ])
    let pending: Promise<unknown> | undefined
    listeners.get('activate')!({
      waitUntil: promise => {
        pending = promise
      }
    })
    await pending
    expect(deleted).toEqual(['salp-ide-v1', 'legacy-cache'])
  })

  it('preserves every prefix the runtime uses', async () => {
    const names = DURABLE_ASSET_CACHE_PREFIXES.map(prefix => `${prefix}future-v9`)
    const { listeners, deleted } = loadServiceWorker(names)
    let pending: Promise<unknown> | undefined
    listeners.get('activate')!({
      waitUntil: promise => {
        pending = promise
      }
    })
    await pending
    expect(deleted).toEqual([])
  })
})
