import type { Request } from '@salpland/protocol'
import { createServiceClient } from './serviceClient'
import {
  browserRootPath,
  decodeResponseFrame,
  serviceFrameCall,
  type ServiceFrameCall
} from './serviceFrames'
import type { WorkerRpc } from './workerRpc'
import { toWorkerRoot, type WorkerRoot } from './workerRoots'

/** Service requests cross worker boundaries as transferred frames. */
export type ServiceWorkerRequest = ServiceFrameCall & {
  /** Register this handle under `rootPath` before dispatching the frame. */
  root?: WorkerRoot
  rootPath?: string
}

type RootField = 'rootPath' | 'path' | 'projectPath'

/** Posts still waiting on a root, per worker; later posts queue behind them. */
const queues = new WeakMap<WorkerRpc, { waiting: number; tail: Promise<void> }>()

/**
 * Post in call order. A root resolves to its portable form asynchronously the
 * first time, so its post, and every post after it, waits its turn; with
 * nothing waiting, posts stay synchronous.
 */
function postInOrder<R, T>(
  rpc: WorkerRpc,
  root: R | Promise<R>,
  post: (root: R) => Promise<T>
): Promise<T> {
  let queue = queues.get(rpc)
  if (!queue?.waiting && !(root instanceof Promise)) return post(root)
  if (!queue) queues.set(rpc, (queue = { waiting: 0, tail: Promise.resolve() }))
  const active = queue
  const previous = active.tail
  let release!: () => void
  active.tail = new Promise<void>(resolve => (release = resolve))
  active.waiting++
  return (async () => {
    try {
      await previous
      return post(await root)
    } finally {
      active.waiting--
      release()
    }
  })()
}

/** A retained client always addresses its captured worker, even after replacement. */
export function createWorkerServiceClient(
  rpc: WorkerRpc,
  root?: FileSystemDirectoryHandle,
  rootField: RootField = 'rootPath'
) {
  const frameCall = (request: Request, portable?: WorkerRoot): ServiceWorkerRequest => {
    if (!root || !portable) return serviceFrameCall(request)
    const rootPath = browserRootPath(root)
    const given = (request.request as Partial<Record<RootField, unknown>>)[rootField]
    // A draft lies under the project's root; the host resolves it from there.
    const address = typeof given === 'string' && given.startsWith(`${rootPath}/`) ? given : rootPath
    return {
      ...serviceFrameCall({
        ...request,
        request: { ...request.request, [rootField]: address }
      } as Request),
      root: portable,
      rootPath
    }
  }
  const send = <T>(request: Request, decode?: 'worldChunks' | 'worldRegions'): Promise<T> => {
    const portable = root && rootField in request.request ? toWorkerRoot(root) : undefined
    return postInOrder(rpc, portable, value => {
      const call = frameCall(request, value)
      return rpc.request<T>(decode ? { ...call, decode } : call, [call.frame])
    })
  }
  const invoke = async (request: Request) => decodeResponseFrame(await send<ArrayBuffer>(request))
  return {
    isClosed: () => rpc.closed,
    ...createServiceClient({ invoke }),
    /** A world preview load whose meshes the worker decodes before replying. */
    requestDecoded: <T>(request: Request, decode: 'worldChunks' | 'worldRegions') =>
      send<T>(request, decode)
  }
}
