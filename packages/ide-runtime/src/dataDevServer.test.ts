import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { installLockQueue, installMemoryCaches } from './test/cacheStorage'
import bedrockDataUrl from '@salplabs/salp-wasm/bedrock-data'
import {
  BEDROCK_CACHE_NAME,
  BEDROCK_DATA_MESSAGE,
  deliverBedrockDataToWorker,
  loadSharedBedrockBytes,
  resetBedrockDataShare
} from './bedrockDataShare'
import { dataServerFromQuery, followDataServer } from './dataDevServer'

const server = 'http://127.0.0.1:19152'
let stop: (() => void) | undefined

beforeEach(() => {
  installMemoryCaches('basic')
  installLockQueue()
})
afterEach(async () => {
  stop?.()
  await resetBedrockDataShare({ clearCache: true })
  vi.unstubAllGlobals()
})

it('takes data only from this computer', () => {
  expect(dataServerFromQuery(`?data=${server}`)).toBe(server)
  expect(dataServerFromQuery('?data=http://localhost:1/x')).toBe('http://localhost:1')
  for (const other of ['', '?data=', '?data=x', '?data=https://example.com', '?data=file:///tmp'])
    expect(dataServerFromQuery(other)).toBeUndefined()
})

it('loads from the server, leaves the stored copy alone, and reloads after a change', async () => {
  const cache = await caches.open(BEDROCK_CACHE_NAME)
  await cache.put(bedrockDataUrl, new Response(new Uint8Array([9])))
  let change!: () => void
  const changed = new Promise<void>(resolve => (change = resolve))
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === `${server}/data.bin`) return new Response(new Uint8Array([1, 2]))
      if (url === `${server}/revision`) return new Response('7')
      expect(url).toBe(`${server}/revision?after=7`)
      await changed
      return new Response('8')
    })
  )
  const reload = vi.fn()
  stop = followDataServer(server, reload)

  const postMessage = vi.fn()
  deliverBedrockDataToWorker({ postMessage } as unknown as Worker)
  expect(postMessage).toHaveBeenCalledWith({ type: BEDROCK_DATA_MESSAGE, server })

  expect(await loadSharedBedrockBytes()).toEqual(new Uint8Array([1, 2]))
  const stored = await (await cache.match(bedrockDataUrl))!.arrayBuffer()
  expect(new Uint8Array(stored)).toEqual(new Uint8Array([9]))

  expect(reload).not.toHaveBeenCalled()
  change()
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
})

it('says how to start the server when it is not running', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
  stop = followDataServer(server, vi.fn())
  await expect(loadSharedBedrockBytes()).rejects.toThrow('Start `salp data dev`')
})
