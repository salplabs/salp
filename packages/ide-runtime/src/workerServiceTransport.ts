import type { Request } from '@salplabs/protocol'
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
const queues = new WeakMap<WorkerRpc, Promise<void>>()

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
  const previous = queues.get(rpc)
  if (!previous && !(root instanceof Promise)) return post(root)
  const { promise, resolve } = Promise.withResolvers<void>()
  queues.set(rpc, promise)
  return (async () => {
    try {
      await previous
      return post(await root)
    } finally {
      if (queues.get(rpc) === promise) queues.delete(rpc)
      resolve()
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
  const send = <T>(
    request: Request,
    decode?: 'worldChunks' | 'worldRegions',
    signal?: AbortSignal
  ): Promise<T> => {
    const portable = root && rootField in request.request ? toWorkerRoot(root) : undefined
    return postInOrder(rpc, portable, value => {
      signal?.throwIfAborted()
      const call = frameCall(request, value)
      return rpc.request<T>(decode ? { ...call, decode } : call, [call.frame])
    })
  }
  const invoke = async (request: Request, signal?: AbortSignal) =>
    decodeResponseFrame(await send<ArrayBuffer>(request, undefined, signal))
  return {
    isClosed: () => rpc.closed,
    ...createServiceClient({ invoke }),
    /** A world preview load whose meshes the worker decodes before replying. */
    requestDecoded: <T>(request: Request, decode: 'worldChunks' | 'worldRegions') =>
      send<T>(request, decode)
  }
}
