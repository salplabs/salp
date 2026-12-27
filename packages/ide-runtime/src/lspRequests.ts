/** One-off LSP requests issued by the IDE itself, outside CodeMirror. */

/** A transport that lets the IDE claim responses to its own LSP requests. */
export type LspRequestConnection = {
  send: (message: string) => void
  subscribe: (handler: (value: string) => void) => void
  unsubscribe: (handler: (value: string) => void) => void
  subscribeRequest?: (handler: (value: string, message?: () => unknown) => boolean) => void
  unsubscribeRequest?: (handler: (value: string, message?: () => unknown) => boolean) => void
  ready: Promise<void>
}

function parseMessage(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export function oneShotRequest<T>(
  connection: LspRequestConnection,
  method: string,
  params: Record<string, unknown>,
  idPrefix: string,
  parse: (result: unknown) => T,
  signal?: AbortSignal
): Promise<T> {
  const request = connection.ready.then(
    () =>
      new Promise<T>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('The request was aborted.', 'AbortError'))
          return
        }
        const id = `${idPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        let timeout: ReturnType<typeof setTimeout> | undefined
        let removeAbortListener: (() => void) | undefined
        let settled = false
        const unsubscribe = () => {
          if (connection.unsubscribeRequest) connection.unsubscribeRequest(handler)
          else connection.unsubscribe(handler)
          removeAbortListener?.()
        }
        const settle = () => {
          if (settled) return false
          settled = true
          unsubscribe()
          if (timeout) clearTimeout(timeout)
          return true
        }
        const handler = (raw: string, parsed?: () => unknown): boolean => {
          // Request transports share one parse of each message across handlers.
          const message = (parsed ? parsed() : parseMessage(raw)) as
            | {
                id?: string | number
                result?: unknown
                error?: { message?: string }
              }
            | undefined
          // A malformed unrelated message still belongs to the regular LSP
          // transport, so do not hide it from CodeMirror.
          if (!message || typeof message !== 'object' || message.id !== id) return false

          if (!settle()) return true
          if (message.error) {
            reject(new Error(message.error.message ?? `${method} failed`))
            return true
          }
          try {
            resolve(parse(message.result))
          } catch (error) {
            reject(error)
          }
          return true
        }
        if (connection.subscribeRequest) connection.subscribeRequest(handler)
        else connection.subscribe(handler)
        timeout = setTimeout(() => {
          if (settle()) reject(new Error(`${method} timed out`))
        }, 30_000)
        if (signal) {
          const abort = () => {
            if (settle()) reject(new DOMException('The request was aborted.', 'AbortError'))
          }
          signal.addEventListener('abort', abort, { once: true })
          removeAbortListener = () => signal.removeEventListener('abort', abort)
          if (signal.aborted) {
            abort()
            return
          }
        }
        try {
          connection.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              method,
              params
            })
          )
        } catch (error) {
          if (settle()) reject(error)
        }
      })
  )
  if (!signal) return request

  // Abort while the transport is still becoming ready as well as after the
  // request has been subscribed. Without this outer guard a disconnected
  // worker could keep every stale visual-editor refresh pending indefinitely.
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const abort = () => {
      if (settled) return
      settled = true
      reject(new DOMException('The request was aborted.', 'AbortError'))
    }
    const cleanup = () => signal.removeEventListener('abort', abort)
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    request.then(
      value => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
  })
}
