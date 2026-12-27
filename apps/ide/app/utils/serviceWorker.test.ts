import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const workerSource = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8')

type WorkerFetchEvent = {
  request: Request
  respondWith(response: Promise<Response>): void
  waitUntil(work: Promise<unknown>): void
}

function worker() {
  let onFetch!: (event: WorkerFetchEvent) => void
  const stored = new Map<string, Response>()
  const key = (request: Request | string) => (typeof request === 'string' ? request : request.url)
  const put = vi.fn(async (request: Request | string, response: Response) => {
    stored.set(key(request), response.clone())
  })
  const caches = {
    open: vi.fn(async () => ({ put })),
    match: vi.fn(async (request: Request | string) => stored.get(key(request))?.clone())
  }
  const fetch = vi.fn<(request: Request, init?: RequestInit) => Promise<Response>>()
  runInNewContext(workerSource, {
    self: {
      location: new URL('https://salp.test/app'),
      addEventListener: (name: string, listener: (event: WorkerFetchEvent) => void) => {
        if (name === 'fetch') onFetch = listener
      }
    },
    URL,
    fetch,
    caches
  })
  async function request(path: string, destination?: string): Promise<Response> {
    const request = new Request(new URL(path, 'https://salp.test'))
    if (destination) Object.defineProperty(request, 'destination', { value: destination })
    let response!: Promise<Response>
    const pending: Promise<unknown>[] = []
    onFetch({
      request,
      respondWith: value => (response = value),
      waitUntil: work => pending.push(work)
    })
    const result = await response
    await Promise.all(pending)
    return result
  }
  return { stored, put, fetch, caches, request }
}

describe('service worker manifest updates', () => {
  it.each([
    { path: '/manifest.webmanifest', destination: undefined },
    { path: '/metadata.json', destination: 'manifest' }
  ])(
    'replaces a previously cached manifest with new file handlers at $path',
    async ({ path, destination }) => {
      const f = worker()
      const original = JSON.stringify({ name: 'Salp' })
      const updated = JSON.stringify({ name: 'Salp', file_handlers: [{ action: '/' }] })
      const url = `https://salp.test${path}`
      f.stored.set(url, new Response(original))
      f.fetch.mockResolvedValueOnce(new Response(updated))
      expect(await (await f.request(path, destination)).text()).toBe(updated)
      expect(f.fetch).toHaveBeenCalledWith(expect.objectContaining({ url }), { cache: 'no-cache' })
      expect(await f.stored.get(url)!.text()).toBe(updated)
      expect(f.put).toHaveBeenCalledOnce()
    }
  )

  it('uses the latest cached manifest when an installed app launches offline', async () => {
    const f = worker()
    const manifest = JSON.stringify({ file_handlers: [{ action: '/' }] })
    f.stored.set('https://salp.test/manifest.webmanifest', new Response(manifest))
    f.fetch.mockRejectedValueOnce(new TypeError('Offline'))
    expect(await (await f.request('/manifest.webmanifest', 'manifest')).text()).toBe(manifest)
    expect(f.fetch).toHaveBeenCalledOnce()
    expect(f.put).not.toHaveBeenCalled()
  })

  it('does not replace a working cached manifest with a server error', async () => {
    const f = worker()
    const url = 'https://salp.test/manifest.webmanifest'
    const manifest = JSON.stringify({ name: 'Salp' })
    f.stored.set(url, new Response(manifest))
    f.fetch.mockResolvedValueOnce(new Response('Unavailable', { status: 503 }))
    expect((await f.request('/manifest.webmanifest', 'manifest')).status).toBe(503)
    expect(await f.stored.get(url)!.text()).toBe(manifest)
    expect(f.put).not.toHaveBeenCalled()
  })

  it('propagates an offline failure when no manifest has been cached', async () => {
    const f = worker()
    const error = new TypeError('Offline')
    f.fetch.mockRejectedValueOnce(error)
    await expect(f.request('/manifest.webmanifest', 'manifest')).rejects.toBe(error)
  })

  it('continues serving content-hashed WASM from cache', async () => {
    const f = worker()
    const url = 'https://salp.test/salp_wasm_abcdef.wasm'
    f.stored.set(url, new Response(new Uint8Array([1, 2, 3])))
    expect(new Uint8Array(await (await f.request('/salp_wasm_abcdef.wasm')).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3])
    )
    expect(f.fetch).not.toHaveBeenCalled()
  })
})
