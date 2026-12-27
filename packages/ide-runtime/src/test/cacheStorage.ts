import { vi } from 'vite-plus/test'

const requestUrl = (request: RequestInfo | URL) =>
  typeof request === 'string' ? request : request instanceof Request ? request.url : String(request)

export function installMemoryCaches(methods: 'basic' | 'withDelete' | 'full' = 'full') {
  const keyOf = methods === 'full' ? requestUrl : String
  const stores = new Map<string, Map<string, Response>>()
  vi.stubGlobal('caches', {
    async open(name: string) {
      let store = stores.get(name)
      if (!store) {
        store = new Map()
        stores.set(name, store)
      }
      const cache = {
        async match(request: RequestInfo) {
          return store!.get(keyOf(request))?.clone()
        },
        async put(request: RequestInfo, response: Response) {
          store!.set(keyOf(request), response.clone())
        }
      }
      // A store without keys() also exercises best-effort eviction after a write.
      if (methods === 'basic') return cache
      const mutable = {
        ...cache,
        async delete(request: RequestInfo) {
          return store!.delete(keyOf(request))
        }
      }
      if (methods === 'withDelete') return mutable
      return {
        ...mutable,
        async keys() {
          return [...store!.keys()].map(url => new Request(url))
        }
      }
    },
    async delete(name: string) {
      return stores.delete(name)
    }
  })
  return stores
}

export function installLockQueue() {
  let chain: Promise<unknown> = Promise.resolve()
  vi.stubGlobal('navigator', {
    locks: {
      request<T>(_name: string, callback: () => Promise<T> | T): Promise<T> {
        const run = chain.then(() => callback())
        chain = run.then(
          () => undefined,
          () => undefined
        )
        return run
      }
    }
  })
}
