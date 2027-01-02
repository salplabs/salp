import type { ProjectSession } from './contracts'
import { captureSessionChanges, isDraftChange } from './sessionChanges'
import { HostFailure } from './protocol'

function closedFailure(): HostFailure {
  return new HostFailure({
    code: 'closed',
    message: 'Project session is closed',
    paths: [],
    causes: []
  })
}

type SessionHost = Omit<ProjectSession, 'build'> & {
  build: (
    ...args: [...Parameters<ProjectSession['build']>, publication: AbortSignal]
  ) => ReturnType<ProjectSession['build']>
}

/** Serialize host operations. Changes revoke publication even for builds still in the queue. */
export function ownProjectSession(host: SessionHost, savedRevision?: () => number): ProjectSession {
  let tail: Promise<unknown> = Promise.resolve()
  let closing: Promise<void> | undefined
  let publication: AbortController | undefined
  const waiters = new Set<(error: HostFailure) => void>()

  function invalidate() {
    publication?.abort()
    publication = undefined
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(closedFailure())
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    waiters.add(reject)
    const result = tail.then(() => {
      waiters.delete(reject)
      if (closing) throw closedFailure()
      return operation()
    })
    tail = result.then(resolve, reject)
    return promise
  }

  return {
    dependencyGraph: () =>
      enqueue(async () => {
        const graph = await (host.dependencyGraph?.() ??
          Promise.resolve({ built: false, current: false, nodes: [] }))
        if (closing) throw closedFailure()
        return graph
      }),
    ...(host.exportSession
      ? {
          exportSession: (request: Parameters<NonNullable<typeof host.exportSession>>[0]) =>
            enqueue(() => host.exportSession!(request))
        }
      : {}),
    build(progress, options) {
      if (closing) return Promise.reject(closedFailure())
      const { signal } = (publication ??= new AbortController())
      return enqueue(() => host.build(progress, options, signal))
    },
    ...(host.watch ? { watch: (changed: () => void) => enqueue(() => host.watch!(changed)) } : {}),
    lint: options => enqueue(() => host.lint(options)),
    applyChanges(changes, progress) {
      if (closing) return Promise.reject(closedFailure())
      // Drafts can arrive during a build of saved files without revoking publication.
      if (savedRevision) {
        changes = changes.filter(change => !isDraftChange(change))
        if (!changes.length) return Promise.resolve({ revision: savedRevision(), changed: [] })
      }
      invalidate()
      const captured = captureSessionChanges(changes)
      return enqueue(() => host.applyChanges(captured, progress))
    },
    setMode(mode) {
      invalidate()
      return enqueue(() => host.setMode(mode))
    },
    configure(configuration) {
      invalidate()
      return enqueue(() => host.configure(configuration))
    },
    flushCache: () => enqueue(() => host.flushCache()),
    cancel() {
      if (closing) return
      invalidate()
      host.cancel()
    },
    dispose() {
      if (closing) return closing
      const release = Promise.withResolvers<void>()
      closing = release.promise
      invalidate()
      // A script may never finish. Reject queued callers now and let the host
      // terminate computation or drain a commit it has already authorized.
      const canceled = closedFailure()
      for (const fail of waiters) fail(canceled)
      waiters.clear()
      tail = Promise.resolve()
      try {
        release.resolve(host.dispose())
      } catch (error) {
        release.reject(error)
      }
      return closing
    }
  }
}
