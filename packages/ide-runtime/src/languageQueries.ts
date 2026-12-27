/** Typed project queries answered by a language session. */

import type { LanguageQuery, LanguageQueryResult } from '@salpland/protocol'

/** A language session that answers typed project queries. */
export type LanguageQueryConnection = {
  ready: Promise<void>
  query: (query: LanguageQuery, signal?: AbortSignal) => Promise<LanguageQueryResult>
}

type ResultOf<T extends LanguageQueryResult['type']> = Extract<LanguageQueryResult, { type: T }>

function aborted(): DOMException {
  return new DOMException('The request was aborted.', 'AbortError')
}

/** Settle with `promise`, or reject as soon as `signal` aborts. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(aborted())
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      }
    )
  })
}

/**
 * Run `query` once the session is ready and check the result variant. Queries
 * that answer from open documents alone may pass `beforeIndexed` to skip the
 * wait for project indexing, which can take seconds in large projects.
 */
export async function runLanguageQuery<T extends LanguageQueryResult['type']>(
  connection: LanguageQueryConnection,
  query: LanguageQuery,
  expected: T,
  signal?: AbortSignal,
  options?: { beforeIndexed?: boolean }
): Promise<ResultOf<T>> {
  if (!options?.beforeIndexed) await abortable(connection.ready, signal)
  if (signal?.aborted) throw aborted()
  const result = await abortable(
    signal ? connection.query(query, signal) : connection.query(query),
    signal
  )
  if (result.type !== expected) {
    throw new Error(`language query ${query.type} answered with ${result.type}`)
  }
  return result as ResultOf<T>
}
