import type { WorldPreviewSession } from './worldPreview'
import { HostFailure } from './protocol'

/** Keep concurrent preview work, while draining accepted calls before release. */
export function ownWorldSession(host: WorldPreviewSession): WorldPreviewSession {
  const active = new Set<Promise<unknown>>()
  let closing: Promise<void> | undefined
  let cancellationFailure: unknown

  function accept<T>(operation: () => Promise<T>): Promise<T> {
    if (closing)
      return Promise.reject(
        new HostFailure({
          code: 'closed',
          message: 'World session is closed',
          paths: [],
          causes: []
        })
      )
    if (cancellationFailure) return Promise.reject(cancellationFailure)
    const { promise: result, resolve, reject } = Promise.withResolvers<T>()
    active.add(result)
    const settled = () => active.delete(result)
    void result.then(settled, settled)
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
      if (closing) return
      // Hosts may return an acknowledgement even though cancellation is a
      // fire-and-forget facade action. Own it and keep failures observable.
      void accept(() => Promise.resolve(host.cancelLoadsBefore(generation))).catch(cause => {
        cancellationFailure = cause
      })
    },
    close() {
      if (!closing) {
        closing = (async () => {
          await Promise.allSettled(active)
          const failures: unknown[] = cancellationFailure ? [cancellationFailure] : []
          try {
            await host.close()
          } catch (cause) {
            if (!failures.includes(cause)) failures.push(cause)
          }
          if (failures.length === 1) throw failures[0]
          if (failures.length) throw new AggregateError(failures, 'World session cleanup failed')
        })()
        void closing.catch(() => undefined)
      }
      return closing
    }
  }
}
