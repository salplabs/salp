import {
  beginOwnershipClose,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork,
  type OwnershipState
} from '@salpland/task-queue'
import type { WorldPreviewSession } from './worldPreview'
import { HostFailure } from './protocol'

/** Keep concurrent preview work, while draining accepted calls before release. */
export function ownWorldSession(host: WorldPreviewSession): WorldPreviewSession {
  const active = new Set<Promise<unknown>>()
  let closing: Promise<void> | undefined
  let ownership: OwnershipState = initialOwnership()
  let cancellationFailure: unknown

  function accept<T>(operation: () => Promise<T>): Promise<T> {
    if (!ownershipAcceptsWork(ownership))
      return Promise.reject(
        new HostFailure({
          code: 'closed',
          message: 'World session is closed',
          paths: [],
          causes: []
        })
      )
    if (cancellationFailure) return Promise.reject(cancellationFailure)
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<T>((fulfilled, rejected) => {
      resolve = fulfilled
      reject = rejected
    })
    active.add(result)
    void result.then(
      () => active.delete(result),
      () => active.delete(result)
    )
    try {
      Promise.resolve(operation()).then(resolve, reject)
    } catch (cause) {
      reject(cause)
    }
    return result
  }

  return {
    ...host,
    listChunks: (...args) => accept(() => host.listChunks(...args)),
    describeDimension: (...args) => accept(() => host.describeDimension(...args)),
    listRegionOccupancy: (...args) => accept(() => host.listRegionOccupancy(...args)),
    loadRegions: (...args) => accept(() => host.loadRegions(...args)),
    loadChunks: (...args) => accept(() => host.loadChunks(...args)),
    applyEdits: (...args) => accept(() => host.applyEdits(...args)),
    readBlocks: (...args) => accept(() => host.readBlocks(...args)),
    save: () => accept(() => host.save()),
    revert: () => accept(() => host.revert()),
    cancelLoadsBefore(generation) {
      if (!ownershipAcceptsWork(ownership)) return
      // Hosts may return an acknowledgement even though cancellation is a
      // fire-and-forget facade action. Own it and keep failures observable.
      void accept(() => Promise.resolve(host.cancelLoadsBefore(generation))).catch(cause => {
        cancellationFailure = cause
      })
    },
    close() {
      if (!closing) {
        ownership = beginOwnershipClose(ownership)
        closing = (async () => {
          try {
            await Promise.allSettled([...active])
            const failures: unknown[] = cancellationFailure ? [cancellationFailure] : []
            try {
              await host.close()
            } catch (cause) {
              if (!failures.includes(cause)) failures.push(cause)
            }
            if (failures.length === 1) throw failures[0]
            if (failures.length) throw new AggregateError(failures, 'World session cleanup failed')
          } finally {
            ownership = finishOwnershipClose(ownership)
          }
        })()
        void closing.catch(() => undefined)
      }
      return closing
    }
  }
}
