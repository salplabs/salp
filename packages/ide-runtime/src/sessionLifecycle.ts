import {
  beginOwnershipClose,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork,
  type OwnershipState
} from '@salpland/task-queue'
import type { ProjectSession } from './contracts'
import { HostFailure } from './protocol'

function closedFailure(): HostFailure {
  return new HostFailure({
    code: 'closed',
    message: 'Project session is closed',
    paths: [],
    causes: []
  })
}

/** Serialize host access; dispose cancels immediately and lets the host drain/terminate. */
export function ownProjectSession(host: ProjectSession, invalidate?: () => void): ProjectSession {
  let tail: Promise<unknown> = Promise.resolve()
  let closing: Promise<void> | undefined
  let ownership: OwnershipState = initialOwnership()
  const waiters = new Set<(error: HostFailure) => void>()

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (!ownershipAcceptsWork(ownership)) {
      return Promise.reject(closedFailure())
    }
    return new Promise<T>((resolve, reject) => {
      const fail = (error: HostFailure) => reject(error)
      waiters.add(fail)
      const result = tail.then(() => {
        waiters.delete(fail)
        if (!ownershipAcceptsWork(ownership)) {
          throw closedFailure()
        }
        return operation()
      })
      tail = result.catch(() => undefined)
      result.then(resolve, reject)
    })
  }

  return {
    dependencyGraph: () =>
      enqueue(async () => {
        const graph = await (host.dependencyGraph?.() ??
          Promise.resolve({ built: false, current: false, nodes: [] }))
        if (!ownershipAcceptsWork(ownership)) throw closedFailure()
        return graph
      }),
    ...(host.exportSession
      ? {
          exportSession: (request: Parameters<NonNullable<typeof host.exportSession>>[0]) =>
            enqueue(() => host.exportSession!(request))
        }
      : {}),
    build: (progress, options) => enqueue(() => host.build(progress, options)),
    ...(host.watch ? { watch: (changed: () => void) => enqueue(() => host.watch!(changed)) } : {}),
    lint: options => enqueue(() => host.lint(options)),
    applyChanges: (changes, progress) => {
      if (ownershipAcceptsWork(ownership)) invalidate?.()
      return enqueue(() => host.applyChanges(changes, progress))
    },
    setMode: mode => {
      if (ownershipAcceptsWork(ownership)) invalidate?.()
      return enqueue(() => host.setMode(mode))
    },
    configure: configuration => {
      if (ownershipAcceptsWork(ownership)) invalidate?.()
      return enqueue(() => host.configure(configuration))
    },
    flushCache: () => enqueue(() => host.flushCache()),
    cancel: () => {
      if (ownershipAcceptsWork(ownership)) host.cancel()
    },
    dispose() {
      if (closing) return closing
      ownership = beginOwnershipClose(ownership)
      // Reject queued waiters so close cannot hang behind an infinite script
      // still sitting on `tail`. Do **not** cancel here: the host dispose path
      // cancels only while computing and drains once publication has begun.
      const canceled = closedFailure()
      for (const fail of waiters) fail(canceled)
      waiters.clear()
      tail = Promise.resolve()
      // Keep synchronous host failures on the promise surface too.
      closing = (async () => {
        try {
          await host.dispose()
        } finally {
          ownership = finishOwnershipClose(ownership)
        }
      })()
      return closing
    }
  }
}
