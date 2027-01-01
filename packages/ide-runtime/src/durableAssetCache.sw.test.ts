import { readFileSync } from 'node:fs'
import { expect, it } from 'vite-plus/test'
import { BEDROCK_ASSET_CACHE, WASM_ASSET_CACHE } from './durableAssetCache'
import { wasmFetchLock } from './wasmModuleShare'

// The service worker is a plain script, so it repeats these names.
it('the service worker uses the caches and locks of the runtime', () => {
  const source = readFileSync(
    new URL('../../../apps/ide/app/boot/host/web/serviceWorker.js', import.meta.url),
    'utf8'
  )
  const runtime = readFileSync(new URL('./bedrockDataShare.ts', import.meta.url), 'utf8')
  const bedrockLock = runtime.match(/BEDROCK_FETCH_LOCK = ('[^']+')/)![1]
  expect([...source.matchAll(/(?:cacheName|lock): ('[^']+')/g)].map(match => match[1])).toEqual([
    `'${BEDROCK_ASSET_CACHE}'`,
    bedrockLock,
    `'${WASM_ASSET_CACHE}'`,
    `'${wasmFetchLock('workspace')}'`,
    `'${WASM_ASSET_CACHE}'`,
    `'${wasmFetchLock('world')}'`
  ])
})
